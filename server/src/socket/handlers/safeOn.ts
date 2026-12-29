// SPDX-License-Identifier: AGPL-3.0-only
import type { ErrorLogger } from "../../logging/errorLogger";
import { databaseFailed } from "../../sync/databaseLook";
import type { SocketWithData } from "../socketTypes";
import {
  errorMessage,
  isSqliteBusy,
  sqliteErrorContext,
} from "./cli/messageWriteRetryQueue";

export type SafeOnOptions = {
  /** Absent: the line goes to the console. */
  errorLogger?: ErrorLogger | null;
  /** What an asking message gets when its listener fails before it answered. */
  errorAnswer?: Record<string, unknown>;
  /** The event that tells a browser, which waits for one, of the failure. */
  errorEvent?: string;
};

/**
 * Puts a listener on a socket so that its failure ends with the message that
 * caused it (#3726). An uncaught throw, or an unhandled rejection, ends the
 * hub's process (#3631): the server installs no handler for either. Every
 * listener under `socket/handlers/**` is registered here.
 *
 * It is the last net, not a repair: a listener whose message must not be lost
 * handles its own failure first (`message` defers a held write, a session's
 * end is taken in whatever its write does).
 *
 * A message that asks for an answer gets an error, once, and only when the
 * listener had not answered yet: the CLI waits for it with no time limit,
 * inside a lock, so silence would hold every later update of that session.
 */
export function safeOn<Args extends unknown[]>(
  socket: SocketWithData,
  event: string,
  options: SafeOnOptions,
  listener: (...args: Args) => unknown
): void {
  socket.on(event, (...args: unknown[]) => {
    const last = args.at(-1);
    let answered = false;
    if (typeof last === "function") {
      args[args.length - 1] = (...answer: unknown[]): void => {
        last(...answer);
        answered = true;
      };
    }
    const fail = (error: unknown): void => {
      try {
        logFailure(socket, event, error, options.errorLogger);
      } catch {
        // A thrown value that cannot even be read must not end the hub either.
      }
      try {
        const message = "The server had an error. Try again.";
        if (options.errorEvent)
          socket.emit(options.errorEvent, { ...Object(args[0]), message });
        if (answered || typeof last !== "function") return;
        answered = true;
        last(
          options.errorAnswer ?? {
            result: "error",
            reason: `listener "${event}" failed`,
          }
        );
      } catch {
        // The socket is gone: nobody is left to tell.
      }
    };
    try {
      const result = listener(...(args as Args));
      if (result instanceof Promise) result.catch(fail);
    } catch (error) {
      fail(error);
    }
  });
}

/**
 * Takes each connection of a namespace so that a failure ends with that one
 * connection (#3726): a throw in the `connection` event is as uncaught as a
 * listener's, and a runner's line reads its session there.
 *
 * What was taken only in part is closed, because a line without its listeners
 * drops each message in silence. It is closed below socket.io, which the other
 * end takes for a lost network: it comes again after a second, as often as it
 * needs. After `socket.disconnect()` socket.io's client would never come back.
 */
export function safeConnections(
  space: SocketWithData["nsp"],
  errorLogger: ErrorLogger | null | undefined,
  take: (socket: SocketWithData) => void
): void {
  space.on("connection", socket => {
    try {
      take(socket);
    } catch (error) {
      closeFailed(socket, error, errorLogger);
    }
  });
}

/** One line in the log for a connection that failed, and the connection closed. */
export function closeFailed(
  socket: SocketWithData,
  error: unknown,
  errorLogger: ErrorLogger | null | undefined
): void {
  try {
    logFailure(socket, "connection", error, errorLogger);
  } catch {
    // As above: what cannot be read must not end the hub either.
  }
  socket.conn.close();
}

/** One line; never the message's content, which is unscrubbed transcript text. */
function logFailure(
  socket: SocketWithData,
  event: string,
  error: unknown,
  errorLogger: ErrorLogger | null | undefined
): void {
  databaseFailed(error);
  const message = `socket listener "${event}" failed: ${errorMessage(error)}`;
  // Where it was thrown: the frames alone, and for the hub's log alone, because
  // a stored stack is read by a page.
  const { stack = "", message: text = "" } = Object(error) as Partial<Error>;
  const frames = String(stack).replace(text, "").split("\n");
  const place = frames.filter(line => /^\s+at /.test(line));
  if (!errorLogger) {
    console.error([`[socket] ${message}`, ...place].join("\n"));
    return;
  }
  try {
    const written = errorLogger.log("error", message, {
      category: `socket-listener-${event}`,
      sessionId: socket.data.cliSessionId ?? null,
      context: { event, ...sqliteErrorContext(error) },
      // A row is a store write: while the database is held it would wait too.
      persist: !isSqliteBusy(error),
    });
    if (written && place.length > 0)
      console.error([`[socket] "${event}" failed`, ...place].join("\n"));
  } catch {
    // never let a logging failure reach the emitter
  }
}
