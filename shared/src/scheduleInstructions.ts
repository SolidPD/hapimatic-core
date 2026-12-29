// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The standard first and closing blocks of a scheduled run, and what a run of a
 * job is sent of the text that the job was saved with (#7938).
 *
 * The page shows and stores these texts and the hub sends them, so both ask
 * here: the first instructions that the page shows are the ones that are sent.
 *
 * - A scheduled run hands its sign-in over in a private way (#7850).
 * - The first block signs in, sets a mark file, finds the session's own id, and
 *   deletes the ended sessions of the job's earlier runs. A job that is meant to
 *   run once is sent it without the delete (#7907, #7938), and the hub writes the
 *   kind "at" on each session of such a job, which the delete then passes by.
 * - The closing block takes the mark file away and archives the session.
 *
 * Environment variables (set by tmuxSpawnAdapter.ts):
 *   HAPI_SESSION_ID: unique session tag
 *   HAPI_HOME: data directory path (e.g., ~/.hapimatic-dev)
 *   HAPI_SERVER_URL: server URL (e.g., http://localhost:3009)
 *
 * When one of the two texts changes, its form until then joins the older forms
 * below, because each job keeps the text it was saved with (#7850): the older
 * text gives way to the current one at the moment of sending. The saved row is
 * never written, and a person's own words stay as they are. Keep every form that
 * a release has written: the page can hold an older text as a saved default too,
 * and put it into a new job.
 */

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
    if meta.get('scheduleKind') == 'at': continue  # Begun while the job was to run once: kept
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

/** Releases until 2026-10-04 wrote the older name, later ones the newer. */
const OLDER_NAMES = [
  "HAPImatic API", // brand-spelling-allow: as those releases wrote it
  "Hapimatic API",
];

const OLDER_PRE_WORK = `
# ── Pre-Work: Session Lifecycle Setup ──
# Authenticates, signals active state, and cleans up stale sessions from previous cycles.

# 1. Authenticate with Hapimatic API
TOKEN=$(python3 -c "import json; print(json.load(open('\${HAPI_HOME}/settings.json'))['cliApiToken'])")
curl -s -X POST \${HAPI_SERVER_URL}/api/auth -H "Content-Type: application/json" \\
    -d "{\\"accessToken\\": \\"$TOKEN\\"}" > /tmp/_hapi_auth.json
JWT=$(python3 -c "import json; print(json.load(open('/tmp/_hapi_auth.json')).get('token',''))")
rm -f /tmp/_hapi_auth.json

# 2. Create guard file (signals this session is actively working)
GUARD_FILE="/tmp/_hapi_task_done_\${HAPI_SESSION_ID}"
touch "$GUARD_FILE"

# 3. Resolve own session UUID and scheduleId
curl -s -H "Authorization: Bearer $JWT" \${HAPI_SERVER_URL}/api/sessions > /tmp/_hapi_sessions.json
read MY_UUID MY_SCHEDULE_ID <<< $(python3 -c "
import json, os
tag = os.environ.get('HAPI_SESSION_ID', '')
d = json.load(open('/tmp/_hapi_sessions.json'))
for s in d.get('sessions', []):
    if s.get('tag') == tag:
        meta = s.get('metadata') or {}
        print(s['id'], meta.get('scheduleId', ''))
        break
")

# 4. Clean up archived sessions from previous cycles of the same task
if [ -n "$MY_SCHEDULE_ID" ]; then
    STALE_IDS=$(python3 -c "
import json, os
my_tag = os.environ.get('HAPI_SESSION_ID', '')
schedule_id = '$MY_SCHEDULE_ID'
d = json.load(open('/tmp/_hapi_sessions.json'))
ids = []
for s in d.get('sessions', []):
    if s.get('tag') == my_tag: continue       # Skip self
    if s.get('active'): continue              # Skip active sessions
    meta = s.get('metadata') or {}
    if meta.get('scheduleId') != schedule_id: continue  # Different task
    # Check if peer still has a guard file (might still be wrapping up)
    peer_tag = s.get('tag', '')
    if peer_tag and os.path.exists('/tmp/_hapi_task_done_' + peer_tag): continue
    ids.append(s['id'])
print(' '.join(ids))
")
    if [ -n "$STALE_IDS" ]; then
        for SID in $STALE_IDS; do
            curl -s -X DELETE -H "Authorization: Bearer $JWT" "\${HAPI_SERVER_URL}/api/sessions/$SID" > /dev/null
        done
    fi
fi
rm -f /tmp/_hapi_sessions.json
`.trim();

const OLDER_CLOSING = `
# ── Post-Work: Clean Up and Self-Archive ──
# Removes guard file, then terminates this scheduled session.

# 1. Clean up guard file
GUARD_FILE="/tmp/_hapi_task_done_\${HAPI_SESSION_ID}"
rm -f "$GUARD_FILE"

# 2. Authenticate with Hapimatic API
TOKEN=$(python3 -c "import json; print(json.load(open('\${HAPI_HOME}/settings.json'))['cliApiToken'])")
curl -s -X POST \${HAPI_SERVER_URL}/api/auth -H "Content-Type: application/json" \\
    -d "{\\"accessToken\\": \\"$TOKEN\\"}" > /tmp/_hapi_auth.json
JWT=$(python3 -c "import json; print(json.load(open('/tmp/_hapi_auth.json')).get('token',''))")
rm -f /tmp/_hapi_auth.json

# 3. Resolve this session's UUID
curl -s -H "Authorization: Bearer $JWT" \${HAPI_SERVER_URL}/api/sessions > /tmp/_hapi_sessions.json
MY_UUID=$(python3 -c "
import json, os
tag = os.environ.get('HAPI_SESSION_ID', '')
d = json.load(open('/tmp/_hapi_sessions.json'))
for s in d.get('sessions', []):
    if s.get('tag') == tag:
        print(s['id'])
        break
")
rm -f /tmp/_hapi_sessions.json

if [ -z "$MY_UUID" ]; then
    echo "WARNING: Could not resolve session UUID. Archive skipped."
    exit 0
fi

# 4. Archive this session (terminates CLI process — MUST be last command)
curl -s -X POST -H "Authorization: Bearer $JWT" "\${HAPI_SERVER_URL}/api/sessions/$MY_UUID/archive"
# NOTE: Nothing after this line will execute.
`.trim();

const asReleased = (text: string): string[] =>
  OLDER_NAMES.map(name => text.replace("Hapimatic API", name));

export const OLDER_PRE_WORK_FORMS = [
  ...asReleased(OLDER_PRE_WORK),
  // As the page wrote it until #7938: its delete passed by no kept session.
  DEFAULT_PRE_WORK_INSTRUCTIONS.replace(/\n.*'scheduleKind'.*/, ""),
];
export const OLDER_CLOSING_FORMS = asReleased(OLDER_CLOSING);

/** Whether a block stands in a text as whole lines: nobody has changed it. */
export function holdsBlock(text: string, block: string): boolean {
  return `\n${text.trim()}\n`.includes(`\n${block}\n`);
}

/** `older` gives way only where it stands as whole lines; all else stays. */
export function exchangeLines(
  text: string,
  older: string,
  current: string
): string {
  for (let before = ""; text !== before; ) {
    before = text; // again, because one block can stand right behind another
    text = `\n${text}\n`
      .split(`\n${older}\n`)
      .join(`\n${current}\n`)
      .slice(1, -1);
  }
  return text;
}

/** Change a text without the blanks at its two ends, which stay as they are. */
function insideBlanks(text: string, change: (core: string) => string): string {
  const core = text.trim();
  if (!core) return text;
  const at = text.indexOf(core);
  return text.slice(0, at) + change(core) + text.slice(at + core.length);
}

/** A job's instructions as they are sent: each older block in its current form. */
export function currentInstructions(saved: string): string {
  return insideBlanks(saved, core => {
    let text = core;
    for (const older of OLDER_PRE_WORK_FORMS) {
      text = exchangeLines(text, older, DEFAULT_PRE_WORK_INSTRUCTIONS);
    }
    for (const older of OLDER_CLOSING_FORMS) {
      text = exchangeLines(text, older, DEFAULT_CLOSING_INSTRUCTIONS);
    }
    return text;
  });
}

const steps = (block: string): string[] => block.split(/\n\n(?=# \d\. |if )/);

/** The standard first block without its delete: sign in, set the mark, find the id. */
export const KEEPING_PRE_WORK_INSTRUCTIONS = [
  ...steps(DEFAULT_PRE_WORK_INSTRUCTIONS).slice(0, 3),
  steps(DEFAULT_CLOSING_INSTRUCTIONS)[3],
]
  .join("\n\n")
  .replace(/, signals (.*), and cleans up .*/, " and signals $1.");

/**
 * Whether a job is meant to run once: a one-time job, or one with a limit of one
 * run. Known by the limit and not by who began the run, so that the page can show
 * before any run what will be sent.
 */
export function runsOnce(job: {
  scheduleType: string;
  eventCountLimit?: number | null;
}): boolean {
  return job.scheduleType === "at" || job.eventCountLimit === 1;
}

/**
 * The first instructions as a run is sent them. The standard block deletes the
 * ended sessions of earlier runs, which is meant for a job that repeats: a job
 * that is meant to run once keeps them, so it is sent the block without that
 * part (#7907, #7938). It keeps the mark file, because the job can be made a
 * repeating one, whose runs pass by a session that still has it.
 */
export function preWorkAsSent(saved: string, once: boolean): string {
  const text = currentInstructions(saved);
  if (!once) return text;
  return insideBlanks(text, core =>
    exchangeLines(
      core,
      DEFAULT_PRE_WORK_INSTRUCTIONS,
      KEEPING_PRE_WORK_INSTRUCTIONS
    )
  );
}

/**
 * The first instructions as the page stores them. A job that is meant to run
 * once shows the block without its delete, and stores the whole one: so a limit
 * that is raised later brings the clean-up back.
 */
export function preWorkAsSaved(typed: string, once: boolean): string {
  if (!once) return typed;
  return insideBlanks(typed, core =>
    exchangeLines(
      core,
      KEEPING_PRE_WORK_INSTRUCTIONS,
      DEFAULT_PRE_WORK_INSTRUCTIONS
    )
  );
}
