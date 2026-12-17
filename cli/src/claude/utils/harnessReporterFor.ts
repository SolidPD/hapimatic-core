// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Issue #6550: the one reporter wiring the three launchers share (the SDK
 * launcher builds one per launcher instance, outside the per-launch detector
 * reset, S1; the PTY and tmux launchers one per invocation). It is the only
 * place the pure reporter in `harnessSignals.ts` is bound to the logger.
 */
import type { HarnessSignal } from "@hapi/protocol";
import { logger } from "@/ui/logger";
import {
  HARNESS_SIGNAL_LOST_CATEGORY,
  HarnessSignalReporter,
  type HarnessSignalPostResult,
} from "./harnessSignals";

/** What the reporter reads from a launcher's session, each time it posts. */
export type HarnessReporterSession = {
  api: {
    postHarnessSignal: (
      sessionId: string,
      body: HarnessSignal
    ) => Promise<HarnessSignalPostResult>;
  };
  client: { sessionId: string };
};

/**
 * Posts through the session's API and logs to the session log. A signal lost
 * after the last retry goes to the session log AND the hub's error log under
 * `harness-signal-lost`, naming the notice the session never showed (FR-1, F1).
 * The session is read at call time, so a launcher may build the reporter
 * before its session field is set.
 */
export function harnessReporterFor(
  launcher: "sdk" | "pty" | "tmux",
  getSession: () => HarnessReporterSession
): HarnessSignalReporter {
  return new HarnessSignalReporter({
    launcher,
    post: body => {
      const session = getSession();
      return session.api.postHarnessSignal(session.client.sessionId, body);
    },
    logDebug: message => logger.debug(message),
    reportLost: (message, severity) =>
      logger.reportError({
        message,
        severity,
        category: HARNESS_SIGNAL_LOST_CATEGORY,
        sessionId: getSession().client.sessionId,
      }),
  });
}
