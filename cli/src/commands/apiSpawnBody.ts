// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The request body of `hapi api sessions spawn`, moved unchanged from `api.ts`
 * (issue #7281), which sits at its line limit; `api.ts` re-exports both.
 */
import { isPermissionMode, isYoloEquivalentMode } from "@hapi/protocol/modes";
import type { ResolvedSpawnArgs } from "./apiSpawnFlags";

/**
 * The `POST /api/machines/:id/spawn` body for `hapi api sessions spawn`, built
 * from the parsed flags. Pure, so a test catches a flag the body drops (the
 * #1262 trap; issue #6166). Each optional field is spread-guarded: an omitted
 * flag keeps the body byte-identical to a request without it.
 */
export function buildSpawnBody(
  resolved: ResolvedSpawnArgs
): Record<string, unknown> {
  const {
    dir,
    name,
    sessionRole,
    modelMode,
    effort,
    yolo,
    permissionMode,
    parentSessionId,
    mcpSet,
    operatorFacing,
    agent,
    model,
    nativeModelSelection,
  } = resolved;
  return {
    directory: dir,
    earlyReturn: true,
    ...(name ? { name } : {}),
    // Issue #7281: the agent and its model choice, only when a flag gave them;
    // without them the body is byte-identical to before (a Claude spawn).
    ...(agent ? { agent } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(nativeModelSelection ? { nativeModelSelection } : {}),
    ...(sessionRole ? { sessionRole } : {}),
    // Issue #2434: forward the Claude model-mode pin so the session starts on
    // the intended model atomically — no post-spawn `POST /sessions/:id/model`
    // correction.
    ...(modelMode ? { modelMode } : {}),
    // Issue #6166: forward an explicit effort pick; without one the target
    // node's default applies.
    ...(effort ? { effort } : {}),
    // Issue #6218: the permission posture. Omitted → the node's default spawn
    // permission mode, applied server-side.
    ...spawnPostureBody(yolo, permissionMode),
    // Issue #2479: forward the parent link so the spawned session groups under
    // its spawner as a managed peer. May be a tag — the server resolves it.
    ...(parentSessionId ? { parentSessionId } : {}),
    // Issue #6171: the MCP set; without one the target's project default
    // applies, else every server.
    ...(mcpSet ? { mcpSet } : {}),
    // Issue #7225 (R8): the operator-facing mark, only when the flag was given.
    ...(operatorFacing ? { operatorFacing } : {}),
  };
}

/**
 * Issue #6218: the spawn request's posture fields. A named mode travels with
 * the `yolo` it implies, so a server older than #6218 (which drops the unknown
 * `permissionMode` and reads a missing `yolo` as YOLO) starts the peer in
 * `default`, never YOLO. With neither flag the posture stays omitted and the
 * server applies the node's default spawn permission mode.
 */
export function spawnPostureBody(
  yolo: boolean | undefined,
  permissionMode: string | undefined
): { yolo?: boolean; permissionMode?: string } {
  if (yolo) {
    return { yolo: true, ...(permissionMode ? { permissionMode } : {}) };
  }
  if (!permissionMode) return {};
  return {
    yolo:
      isPermissionMode(permissionMode) && isYoloEquivalentMode(permissionMode),
    permissionMode,
  };
}
