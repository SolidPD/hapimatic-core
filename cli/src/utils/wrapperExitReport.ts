// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Issue #7442 (R-3): a last word for what is lost when the wrapper itself ends.
 *
 * The roads there (the killSession call of an archive, an account switch or a
 * restart; SIGTERM; SIGINT; an uncaught error; the end of the session loop) go
 * to `process.exit`, which runs `exit` listeners but no `finally` and no cleanup
 * stack. So the session's queue and a terminal's typing line register a report
 * here. The runner lifecycle runs the reports once the session is closed, and
 * one `exit` listener runs what is registered at the process's end: for the ends
 * that skip the cleanup, and for a message that came after it. There is one
 * listener over a set, as for the tmux env files (#5994), because a wrapper
 * starts terminals an unbounded number of times.
 *
 * Named limits: a SIGKILL leaves no line, nor does a SIGHUP (the wrapper has no
 * handler for it) for what was not reported yet. Three holders of waiting
 * messages register no report: `pendingMessages` and `heldLiveMessages`
 * (apiSession.ts) and the queue of runAgentSession.ts (Gemini, OpenCode).
 */
const reports = new Set<() => void>();
let listening = false;

/** Runs every report registered so far, once; never throws. */
export function runWrapperExitReports(): void {
  for (const report of [...reports]) {
    reports.delete(report);
    try {
      report();
    } catch {
      // Only a failed log write throws here (the logger rethrows it under
      // DEBUG). It must cost neither the other reports their line nor the
      // `exit` listeners behind this one their turn.
    }
  }
}

/**
 * Calls `report` once, when the session is closed or else when the process ends;
 * it must be synchronous. A report that wants both registers itself again.
 * Returns the release, for a holder that has nothing left to report.
 */
export function reportAtWrapperExit(report: () => void): () => void {
  if (!listening) {
    listening = true;
    process.on("exit", runWrapperExitReports);
  }
  reports.add(report);
  return () => {
    reports.delete(report);
  };
}
