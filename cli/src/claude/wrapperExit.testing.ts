// SPDX-License-Identifier: AGPL-3.0-only
/**
 * TEST-ONLY child process for `wrapperExit.childProcess.test.ts` (issue #7442).
 * Nothing imports it: the test starts it with `bun` from `cli/`.
 *
 * It holds waiting messages in the two places a wrapper keeps them, the typing
 * line of a terminal and the session's queue, under the REAL
 * `createRunnerLifecycle` handlers and the REAL killSession handler, so the test
 * can end it on every road a wrapper ends. That needs its own process, because
 * a vitest worker must never call `process.exit` or receive those signals.
 *
 * argv: `terminal` (no consumed ack, as tmux and pty) or `sdk` (it declares the
 * ack, so its next wrapper gets what waits). It prints `READY <log file>` and
 * idles; one line on stdin names the road. The test sets a scratch HOME and
 * HAPI_HOME, so this reaches no live config, log or token.
 */
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import type { ApiSessionClient } from "@/api/apiSession";
import type { RpcHandlerManager } from "@/api/rpc/RpcHandlerManager";
import { createRunnerLifecycle } from "@/agent/runnerLifecycle";
import { AgentSessionBase } from "@/agent/sessionBase";
import { logger } from "@/ui/logger";
import { MessageQueue2 } from "@/utils/MessageQueue2";
import { createTmuxSubmitDelivery } from "./claudeTmuxRemote";
import { registerKillSessionHandler } from "./registerKillSessionHandler";

const kind = process.argv[2];

// The calls the lifecycle and the session base make on a client, and no more.
const client = {
  keepAlive: (): void => undefined,
  updateMetadata: (): void => undefined,
  sendMessageConsumed: (): void => undefined,
  sendSessionDeath: (): void => undefined,
  flush: async (): Promise<void> => undefined,
  close: async (): Promise<void> => undefined,
  getSessionSnapshot: (): { id: string } => ({ id: "session-7442" }),
} as unknown as ApiSessionClient;

const lifecycle = createRunnerLifecycle({
  session: client,
  logTag: "wrapperExit",
});
lifecycle.registerProcessHandlers();
let killSession: (() => unknown) | undefined;
registerKillSessionHandler(
  {
    registerHandler: (_method: string, handler: () => unknown): void => {
      killSession = handler;
    },
  } as unknown as RpcHandlerManager,
  lifecycle.cleanupAndExit
);

const queue = new MessageQueue2<string>(mode => mode);
const session = new AgentSessionBase<string>({
  api: {} as never,
  client,
  path: process.cwd(),
  logPath: logger.logFilePath,
  sessionId: null,
  messageQueue: queue,
  onModeChange: (): void => undefined,
  sessionLabel: "WrapperExit",
  sessionIdLabel: "WrapperExit",
  applySessionIdToMetadata: metadata => metadata,
});
if (kind === "sdk") session.consumedAck();

// One message is typed at once, two stand in line, two wait in the queue.
const line = createTmuxSubmitDelivery({
  sendBody: (): void => undefined,
  sendEnter: (): void => undefined,
  isAlive: () => true,
  submitDelayMs: 60_000,
  onSubmitDropped: message => logger.warn(`NOT-SUBMITTED ${message}`),
});
if (kind === "terminal") for (const m of ["t1", "t2", "t3"]) line.deliver(m);
queue.push("q1", "m", { identity: { id: "id-q1", seq: 41 } });
queue.push("q2", "m", { identity: { id: "id-q2", seq: 42 } });

const roads: Record<string, () => void> = {
  killSession: () => void killSession?.(),
  // As the pty launcher's claude can: a child that takes its time to end. It
  // ignores the SIGTERM of killProcessTree and ends by itself after 6 s.
  "killSession, slow child": () => {
    const slow = spawn(
      "/bin/bash",
      ["-c", "trap '' TERM; echo trapped; exec sleep 6"],
      { stdio: ["ignore", "pipe", "ignore"] }
    );
    slow.stdout.once("data", () => void killSession?.());
  },
  "loop ends": () => void lifecycle.cleanupAndExit(),
  "loop fails": () => process.exit(1),
  "uncaught error": () =>
    void setTimeout(() => {
      throw new Error("a fault in the wrapper");
    }, 0),
  "unhandled rejection": () =>
    void Promise.reject(new Error("a fault in the wrapper")),
};
createInterface({ input: process.stdin }).on("line", road => roads[road]?.());
process.stdout.write(`READY ${logger.logFilePath}\n`);
