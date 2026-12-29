// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The text that a scheduled run is sent: the job's first instructions, its own
 * text, the hub's completion signal and the closing instructions. The standard
 * blocks themselves stand in `shared/src/scheduleInstructions.ts`, which the
 * page reads too (#7938).
 */

import { currentInstructions, preWorkAsSent, runsOnce } from "@hapi/protocol";
import type { ScheduledTask } from "./types";

const OLDER_SIGN_IN = /accessToken\\?"\s*:\s*\\?"\$|Authorization: Bearer \$/;

/**
 * Whether a run is sent a sign-in of the older form after the exchange: a block
 * that a person has changed, or one in the job's main text. It goes as it stands.
 */
export function keepsOwnSignIn(
  task: Pick<
    ScheduledTask,
    "prompt" | "preWorkInstructions" | "closingInstructions"
  >
): boolean {
  return [
    currentInstructions(task.preWorkInstructions?.trim() ?? ""),
    task.prompt,
    currentInstructions(task.closingInstructions?.trim() ?? ""),
  ].some(text => OLDER_SIGN_IN.test(text));
}

/**
 * System-injected completion signal for one scheduled execution (#2701).
 *
 * Tells the session to POST the completion endpoint once its work is done, so
 * the reaper frees its concurrency slot promptly instead of waiting out a
 * runtime ceiling. The session must call it BEFORE any closing/self-archive
 * step: the web's default closing block archives the session, after which
 * nothing else runs (review finding 2701-4).
 *
 * Auth mirrors the closing template above: `CLI_API_TOKEN` when the spawn env
 * carries it, otherwise the instance's `settings.json` (the OmniBox sandbox
 * strips `CLI_API_TOKEN` from the agent env), exchanged for a JWT because
 * every `/api` route requires one. `sessionTag` is `HAPI_SESSION_ID`, which
 * the server compares with the execution's session tag.
 *
 * Phrased as an explicit imperative with a fenced command: a live run showed a
 * session reading bare bash comments as context and never executing them.
 */
export function buildCompletionInstruction(executionId: string): string {
  return `
## Scheduler completion signal — REQUIRED final action

When the task above is complete, and BEFORE you run any closing or
self-archive step below, run this command ONCE with your Bash tool. It tells
the scheduler this session has finished so its slot can be freed. Do not skip
it, even if the task asked for a short reply. If it ends with an error, run it
once more.

\`\`\`bash
TOKEN="\${CLI_API_TOKEN:-$(python3 -c "import json; print(json.load(open('\${HAPI_HOME}/settings.json'))['cliApiToken'])")}"
JWT=$(printf '{"accessToken": "%s"}' "$TOKEN" \\
    | curl -s --max-time 1800 -X POST -H "Content-Type: application/json" -d @- "\${HAPI_SERVER_URL}/api/auth" \\
    | python3 -c "import json, sys; print(json.load(sys.stdin).get('token', ''))")
printf 'Authorization: Bearer %s\\n' "$JWT" \\
    | curl -s --max-time 1800 -X POST -H @- -H "Content-Type: application/json" \\
    -d "{\\"sessionTag\\": \\"\${HAPI_SESSION_ID}\\"}" \\
    "\${HAPI_SERVER_URL}/api/schedules/executions/${executionId}/complete"
\`\`\`
`.trim();
}

/**
 * Assemble the full prompt for a non-heartbeat scheduled spawn:
 * pre-work → task prompt → system completion signal → user closing block.
 * Null/empty user sections are omitted (no spurious separators), and a block
 * that an older release saved is sent in its current form (#7850).
 *
 * Heartbeat tasks reuse one persistent session and must never be told to
 * signal completion, so they are rejected outright (review finding 2701-3).
 *
 * `once`: send the standard first block without its delete, as to a job that is
 * meant to run once.
 */
export function assembleScheduledPrompt(
  task: ScheduledTask,
  executionId: string,
  once: boolean = runsOnce(task)
): string {
  if (task.heartbeatMode) {
    throw new Error(
      `assembleScheduledPrompt: heartbeat task "${task.name}" must not receive a completion signal`
    );
  }
  const sections: string[] = [];
  const preWork = preWorkAsSent(task.preWorkInstructions?.trim() ?? "", once);
  if (preWork) sections.push(preWork);
  sections.push(task.prompt);
  sections.push(buildCompletionInstruction(executionId));
  if (task.closingInstructions?.trim()) {
    sections.push(currentInstructions(task.closingInstructions.trim()));
  }
  return sections.join("\n\n---\n\n");
}
