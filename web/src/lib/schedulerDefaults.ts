// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Default pre-work and closing instruction templates for the create/edit forms.
 *
 * These mirror server/src/extensions/scheduler/scheduler/promptTemplates.ts,
 * the authoritative copy (signInHandOver.test.ts there holds the two equal).
 * The web needs these for pre-populating form fields. A scheduled run hands its
 * sign-in over in a private way (#7850); see that file before changing a text.
 */

export const DEFAULT_PRE_WORK_INSTRUCTIONS = `# ── Pre-Work: Session Lifecycle Setup ──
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
find /tmp/_hapi_auth.json /tmp/_hapi_sessions.json -maxdepth 0 -type f -mmin +30 -delete 2>/dev/null || true`;

export const DEFAULT_CLOSING_INSTRUCTIONS = `# ── Post-Work: Clean Up and Self-Archive ──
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
# NOTE: Nothing after this line will execute.`;
