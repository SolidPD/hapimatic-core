// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Default Pre-Work and Closing Instructions for Scheduled Tasks
 *
 * A scheduled run hands its sign-in over in a private way (#7850). The page
 * holds the same two texts (web/src/lib/schedulerDefaults.ts). When one of them
 * changes, its form until then joins `savedInstructions.ts`, because each job
 * keeps the text it was saved with.
 *
 * These templates provide lifecycle management for non-heartbeat scheduled sessions:
 *   - Pre-work: authenticate, create guard file, resolve session UUID, clean stale sessions
 *     (a one-time job is sent it without the last step, #7907)
 *   - Closing: remove guard file, re-authenticate, self-archive
 *
 * Environment variables (set by tmuxSpawnAdapter.ts):
 *   HAPI_SESSION_ID — unique session tag
 *   HAPI_HOME       — data directory path (e.g., ~/.hapimatic-dev)
 *   HAPI_SERVER_URL  — server URL (e.g., http://localhost:3009)
 */

import {
  OLDER_CLOSING_FORMS,
  OLDER_PRE_WORK_FORMS,
  exchangeLines,
} from "./savedInstructions";
import type { ScheduledTask } from "./types";

export const DEFAULT_PRE_WORK_INSTRUCTIONS = `
# ── Pre-Work: Session Lifecycle Setup ──
# Authenticates, signals active state, and cleans up stale sessions from previous cycles.
# Run the whole block in ONE Bash call: each step uses what the steps before it read.

# 1. Authenticate with Hapimatic API
TOKEN=$(python3 -c "import json; print(json.load(open('\${HAPI_HOME}/settings.json'))['cliApiToken'])")
JWT=$(printf '{"accessToken": "%s"}' "$TOKEN" \\
    | curl -s --max-time 1800 -X POST -H "Content-Type: application/json" -d @- "\${HAPI_SERVER_URL}/api/auth" \\
    | python3 -c "import json, sys; print(json.load(sys.stdin).get('token', ''))")

# 2. Create guard file (signals this session is actively working)
GUARD_FILE="/tmp/_hapi_task_done_\${HAPI_SESSION_ID}"
touch "$GUARD_FILE"

# 3. Resolve own session UUID and scheduleId, and the ended sessions of previous cycles
MY_UUID=$(printf 'Authorization: Bearer %s\\n' "$JWT" \\
    | curl -s --max-time 1800 -H @- "\${HAPI_SERVER_URL}/api/sessions" \\
    | python3 -c "
import json, os
my_tag = os.environ.get('HAPI_SESSION_ID', '')
sessions = json.load(open(0)).get('sessions', [])
me = next((s for s in sessions if s.get('tag') == my_tag), None)
schedule_id = ((me or {}).get('metadata') or {}).get('scheduleId') or ''
ids = [me['id'], schedule_id] if me else []
for s in sessions if schedule_id and os.path.exists('/tmp/_hapi_task_done_' + my_tag) else []:
    if s.get('tag') == my_tag: continue       # Skip self
    if s.get('active'): continue              # Skip active sessions
    meta = s.get('metadata') or {}
    if meta.get('scheduleId') != schedule_id: continue  # Different task
    # Check if peer still has a guard file (might still be wrapping up)
    peer_tag = s.get('tag', '')
    if peer_tag and os.path.exists('/tmp/_hapi_task_done_' + peer_tag): continue
    ids.append(s['id'])
print(' '.join(ids))
" || exit \${PIPESTATUS[1]})
read -r MY_UUID MY_SCHEDULE_ID STALE_IDS <<< "$MY_UUID"

# 4. Clean up archived sessions from previous cycles of the same task
for SID in $STALE_IDS; do
    printf 'Authorization: Bearer %s\\n' "$JWT" \\
        | curl -s --max-time 1800 -X DELETE -H @- "\${HAPI_SERVER_URL}/api/sessions/$SID" > /dev/null
done
# A run of an older release that was cut off can have left these two; one beside this run may still read newer ones.
find /tmp/_hapi_auth.json /tmp/_hapi_sessions.json -maxdepth 0 -type f -mmin +30 -delete 2>/dev/null || true
`.trim();

export const DEFAULT_CLOSING_INSTRUCTIONS = `
# ── Post-Work: Clean Up and Self-Archive ──
# Removes guard file, then terminates this scheduled session.
# Run the whole block in ONE Bash call: each step uses what the steps before it read.

# 1. Clean up guard file
GUARD_FILE="/tmp/_hapi_task_done_\${HAPI_SESSION_ID}"
rm -f "$GUARD_FILE"
find /tmp/_hapi_auth.json /tmp/_hapi_sessions.json -maxdepth 0 -type f -mmin +30 -delete 2>/dev/null || true

# 2. Authenticate with Hapimatic API
TOKEN=$(python3 -c "import json; print(json.load(open('\${HAPI_HOME}/settings.json'))['cliApiToken'])")
JWT=$(printf '{"accessToken": "%s"}' "$TOKEN" \\
    | curl -s --max-time 1800 -X POST -H "Content-Type: application/json" -d @- "\${HAPI_SERVER_URL}/api/auth" \\
    | python3 -c "import json, sys; print(json.load(sys.stdin).get('token', ''))")

# 3. Resolve this session's UUID
MY_UUID=$(printf 'Authorization: Bearer %s\\n' "$JWT" \\
    | curl -s --max-time 1800 -H @- "\${HAPI_SERVER_URL}/api/sessions" \\
    | python3 -c "
import json, os
tag = os.environ.get('HAPI_SESSION_ID', '')
d = json.load(open(0))
for s in d.get('sessions', []):
    if s.get('tag') == tag:
        print(s['id'])
        break
")

if [ -z "$MY_UUID" ]; then
    echo "WARNING: Could not resolve session UUID. Archive skipped."
    exit 0
fi

# 4. Archive this session (terminates CLI process — MUST be last command)
printf 'Authorization: Bearer %s\\n' "$JWT" \\
    | curl -s --max-time 1800 -X POST -H @- "\${HAPI_SERVER_URL}/api/sessions/$MY_UUID/archive"
# NOTE: Nothing after this line will execute.
`.trim();

/** A job's instructions as they are sent: each older block in its current form. */
export function currentInstructions(saved: string): string {
  let text = saved;
  for (const older of OLDER_PRE_WORK_FORMS) {
    text = exchangeLines(text, older, DEFAULT_PRE_WORK_INSTRUCTIONS);
  }
  for (const older of OLDER_CLOSING_FORMS) {
    text = exchangeLines(text, older, DEFAULT_CLOSING_INSTRUCTIONS);
  }
  return text;
}

const steps = (block: string): string[] => block.split(/\n\n(?=# \d\. |if )/);

/** The standard block without its delete: sign in, set the mark, find the id. */
const ONE_TIME_PRE_WORK = [
  ...steps(DEFAULT_PRE_WORK_INSTRUCTIONS).slice(0, 3),
  steps(DEFAULT_CLOSING_INSTRUCTIONS)[3],
]
  .join("\n\n")
  .replace(/, signals (.*), and cleans up .*/, " and signals $1.");

/**
 * The instructions before a job's own text. The standard block deletes the ended
 * sessions of earlier runs, which is meant for a job that repeats: a one-time job
 * that is run again keeps the session of its first run, so it is sent the block
 * without that part (#7907). It keeps the mark, because the job can be saved as a
 * repeating one, whose runs pass by a session that still has it.
 */
function preWorkOf(task: ScheduledTask): string {
  let text = currentInstructions(task.preWorkInstructions?.trim() ?? "");
  if (task.scheduleType !== "at") return text;
  for (let before = ""; text !== before; ) {
    before = text; // again, because one block can stand right behind another
    text = currentInstructions(
      exchangeLines(text, DEFAULT_PRE_WORK_INSTRUCTIONS, ONE_TIME_PRE_WORK)
    );
  }
  return text;
}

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
 */
export function assembleScheduledPrompt(
  task: ScheduledTask,
  executionId: string
): string {
  if (task.heartbeatMode) {
    throw new Error(
      `assembleScheduledPrompt: heartbeat task "${task.name}" must not receive a completion signal`
    );
  }
  const sections: string[] = [];
  const preWork = preWorkOf(task);
  if (preWork) sections.push(preWork);
  sections.push(task.prompt);
  sections.push(buildCompletionInstruction(executionId));
  if (task.closingInstructions?.trim()) {
    sections.push(currentInstructions(task.closingInstructions.trim()));
  }
  return sections.join("\n\n---\n\n");
}
