// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The daemon's wait for its server (#5369).
 *
 * A daemon that starts before its server listens asks again until the server
 * answers. It must not end instead: a systemd unit that allows five starts in
 * 300 seconds gives up on it, and the machine is left without its session
 * service although the server comes up a minute later.
 *
 * The fault is judged by its code and by the missing answer before its text:
 * where `localhost` has two addresses (the machine's hosts file says so), a
 * refused connection is two errors in one, and all its text is "Error".
 *
 * Only the daemon that its unit began waits like this. One begun by hand holds
 * the same lock: if it waited too, the unit's own daemon would find a living one
 * and end, and the unit would stay inactive or use up its starts, so nothing
 * would begin a daemon again after a crash. It does what 1.10.1 did
 * (`HAND_PAUSES_MS`).
 *
 * A line and the thrown error hold the address, the fault's name and a
 * sentence, and nothing else of the request.
 */
import axios from "axios";
import { configuration } from "@/configuration";
import { logger } from "@/ui/logger";
import { noteWaiting } from "./waitingNote";

/** The wait before the daemon ends red. */
const WAIT_MS = 10 * 60_000;
const FIRST_PAUSE_MS = 2_000;
/** So 0, 2, 6, 10, 14 ... 30 s: every moment the loop before #5369 asked at. */
const PAUSE_MS = 4_000;
const SAY_EVERY_MS = 60_000;
/**
 * Begun by hand: five tries, and only while the error's text names a network
 * fault. Where `localhost` has two addresses a refusal has no such text, and the
 * first try decides.
 */
const HAND_PAUSES_MS = [2_000, 4_000, 8_000, 16_000];
/** The limit of one request, as the registration's own. */
const ASK_TIMEOUT_MS = 60_000;

/** Faults without an answer that no waiting mends. */
const ADDRESS_FAULTS = new Set([
  "ENOTFOUND",
  "ERR_BAD_REQUEST",
  "ERR_INVALID_URL",
]);
const NETWORK_FAULT =
  /ECONNREFUSED|ECONNRESET|ETIMEDOUT|timeout|socket hang up/;

export interface ServerWaitClock {
  now(): number;
  sleep(ms: number): Promise<void>;
}

/** Monotonic: a machine that sets its clock while it boots ends no wait. */
const realClock: ServerWaitClock = {
  now: () => performance.now(),
  sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
};

/**
 * Whether systemd itself began this process. It gives the process it begins that
 * process's own number (since 248), and an `exec` keeps the number. Everything
 * below a daemon inherits the daemon's, so another number means "by hand", as no
 * number does (an older systemd, macOS).
 */
function begunByUnit(): boolean {
  return process.env.SYSTEMD_EXEC_PID === String(process.pid);
}

/** The address for a line: no user name, no password, no path. */
export function serverAddress(url: string): string {
  try {
    const { protocol, host } = new URL(url);
    return host ? `${protocol}//${host}` : "(not readable)";
  } catch {
    return "(not readable)";
  }
}

const notNow = (status: number): boolean =>
  status >= 500 || status === 408 || status === 429;

interface Fault {
  /** "ECONNREFUSED", "HTTP 503". */
  name: string;
  /** Set when waiting does not help: what is wrong, in one sentence. */
  sentence?: string;
}

function codeOf(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null | undefined)?.code;
  return typeof code === "string" && code !== "" ? code : undefined;
}

function judge(error: unknown, address: string): Fault {
  const code = codeOf(error) ?? codeOf((error as Error | null)?.cause);
  const status = axios.isAxiosError(error) ? error.response?.status : undefined;
  if (status !== undefined) {
    const name = `HTTP ${status}`;
    if (notNow(status)) return { name };
    if (status === 401) {
      return {
        name,
        sentence: `The server at ${address} refused the token of this machine (${name}). Compare CLI_API_TOKEN, or cliApiToken in settings.json, with the server's.`,
      };
    }
    if (status === 403) {
      return {
        name,
        sentence: `The server at ${address} refused this machine (${name}). Its machine id may be registered under another namespace.`,
      };
    }
    return { name, sentence: notTheServer(address, name) };
  }
  if (axios.isAxiosError(error) && !ADDRESS_FAULTS.has(code ?? "")) {
    return { name: code ?? "no answer" };
  }
  if (code === "ENOTFOUND") {
    return {
      name: code,
      sentence: `The name in ${address} is not known (${code}). Is HAPI_SERVER_URL right?`,
    };
  }
  if (axios.isAxiosError(error) || code === "ERR_INVALID_URL") {
    return {
      name: code ?? "no answer",
      sentence: `HAPI_SERVER_URL is not an address the daemon can ask (${code ?? "no answer"}).`,
    };
  }
  const text = error instanceof Error ? error.message : String(error);
  const seen = NETWORK_FAULT.exec(`${code ?? ""} ${text}`)?.[0];
  if (seen !== undefined) return { name: seen };
  return { name: text, sentence: notTheServer(address, text) };
}

function notTheServer(address: string, what: string): string {
  return `What answers at ${address} is not a Hapimatic server the daemon can register with (${what}). Is HAPI_SERVER_URL right?`;
}

/** The pause before the next try, or undefined: a daemon begun by hand ends. */
function handPause(error: unknown, tries: number): number | undefined {
  const text = error instanceof Error ? error.message : "";
  return NETWORK_FAULT.test(text) ? HAND_PAUSES_MS[tries - 1] : undefined;
}

/**
 * `ask`'s answer, asked again while the server is not up yet. Throws an error
 * whose text says what is wrong: at once on a real fault, after ten minutes
 * when the server never answered (begun by hand: at once, or after five tries).
 */
export async function untilServerAnswers<T>(
  ask: () => Promise<T>,
  clock: ServerWaitClock = realClock
): Promise<T> {
  const address = serverAddress(configuration.serverUrl);
  const byUnit = begunByUnit();
  const upTo = `${WAIT_MS / 60_000} minutes`;
  const plan = byUnit
    ? `waits for it, up to ${upTo}`
    : `tries ${HAND_PAUSES_MS.length + 1} times`;
  const begun = clock.now();
  const seconds = (): number => Math.round((clock.now() - begun) / 1000);
  let saidAt = -Infinity;
  for (let tries = 1; ; tries++) {
    try {
      const answer = await ask();
      if (tries > 1) {
        noteWaiting();
        logger.info(
          `[DAEMON RUN] The server at ${address} answered after ${seconds()} s (${tries} tries)`
        );
      }
      return answer;
    } catch (error) {
      const fault = judge(error, address);
      if (fault.sentence !== undefined) throw new Error(fault.sentence);
      const pause = byUnit
        ? tries === 1
          ? FIRST_PAUSE_MS
          : PAUSE_MS
        : handPause(error, tries);
      if (pause === undefined) {
        throw new Error(
          `The server at ${address} does not answer (${fault.name}). Is it running, and is HAPI_SERVER_URL its address? Only a daemon that its systemd unit began waits longer for it.`
        );
      }
      if (byUnit && clock.now() - begun >= WAIT_MS) {
        throw new Error(
          `The server at ${address} did not answer for ${upTo} (last: ${fault.name}). Is it running, and is HAPI_SERVER_URL its address?`
        );
      }
      if (byUnit && tries === 1) noteWaiting(address);
      if (clock.now() - saidAt >= SAY_EVERY_MS) {
        saidAt = clock.now();
        logger.warn(
          `[DAEMON RUN] The server at ${address} does not answer yet (${fault.name}, ${seconds()} s, ${tries} tries); the daemon ${plan}`
        );
      }
      await clock.sleep(pause);
    }
  }
}

/**
 * Waits until the server answers at all. Any answer but "not now" will do: what
 * it is worth, the registration finds out. A daemon begun by hand asks nothing
 * here: in 1.10.1 its registration was its first question.
 */
export async function waitForServer(clock?: ServerWaitClock): Promise<void> {
  if (!begunByUnit()) return;
  await untilServerAnswers(
    () =>
      axios.get(`${configuration.serverUrl}/api/version`, {
        timeout: ASK_TIMEOUT_MS,
        validateStatus: status => !notNow(status),
      }),
    clock
  );
}
