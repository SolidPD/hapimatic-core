// SPDX-License-Identifier: AGPL-3.0-only
import type { InstanceKind } from "@hapi/protocol/instanceKind";
import {
  describeServerInstanceKind,
  getServerInstanceKind,
} from "../services/serverInstanceKind";

/**
 * Issue #7031: the ONE place the hub starts `gh`, and the one rule for using this node's
 * GitHub login at all.
 *
 * A TEST instance uses none of the node's own logins, so there `spawnHostGh` starts nothing
 * and `resolveGitHubToken` (`githubRest.ts`) reads no environment token. Both are needed:
 * most callers use either one, whichever answers, so stopping `gh` alone would send the
 * node's token instead. The gateway broker stays usable at a loopback address only
 * (`githubBrokerClient.ts`), which is where the lanes' stand-in listens.
 *
 * Always start `gh` through this module, because `hostGitHubCallers.test.ts` fails a server
 * file that starts it by itself.
 */

/** Why a feature refuses, for a log line or a denial reason. */
export const HOST_GITHUB_OFF_REASON =
  "a test instance does not use this node's GitHub login (#7031)";

/** True when this process must not use the node's GitHub login. */
export function hostGitHubOff(
  kind: InstanceKind = getServerInstanceKind()
): boolean {
  return kind === "test";
}

/** Thrown (as a rejection) instead of starting `gh` on a test instance. */
export class HostGitHubOffError extends Error {
  constructor() {
    super(HOST_GITHUB_OFF_REASON);
    this.name = "HostGitHubOffError";
  }
}

let offLogged = false;

/**
 * One line per process (R8). Its fixed text stays one literal: a per-node check greps for
 * it. A caller that refuses before it reaches {@link spawnHostGh} calls this itself.
 */
export function logHostGitHubOff(): void {
  if (offLogged) return;
  offLogged = true;
  console.log(
    `[github] this node's GitHub login is off on a test instance (#7031): ${describeServerInstanceKind() ?? "kind=test"}. If this is a real instance, write "real" in <data dir>/instance-kind and restart the server and the daemon.`
  );
}

/** Test seam: forget that the line was written. */
export function resetHostGitHubOffLogForTests(): void {
  offLogged = false;
}

/**
 * Run one command (`gh …`) as this node's user and collect its outcome. A missing binary
 * REJECTS ("Executable not found in $PATH").
 *
 * It must stay `async`: a refusal is then a rejection, never a synchronous throw, which
 * would skip a caller's own cleanup. `SIGKILL` ends the child when the caller's limit
 * passes or its signal aborts, because Bun's default (SIGTERM) can be ignored. With neither
 * option the child runs with no limit, as before.
 */
export async function spawnHostGh(
  argv: string[],
  opts: { timeoutMs?: number; signal?: AbortSignal } = {}
): Promise<{ code: number; stdout: string; stderr: string }> {
  if (hostGitHubOff()) {
    logHostGitHubOff();
    throw new HostGitHubOffError();
  }
  const { timeoutMs, signal } = opts;
  const proc = Bun.spawn(argv, {
    stdout: "pipe",
    stderr: "pipe",
    ...(timeoutMs !== undefined ? { timeout: timeoutMs } : {}),
    ...(signal ? { signal } : {}),
    ...(timeoutMs !== undefined || signal
      ? { killSignal: "SIGKILL" as const }
      : {}),
  });
  const [code, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  return { code, stdout, stderr };
}
