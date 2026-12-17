// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Issue #7083 (R3): refuse a prompt to a session whose working folder is gone.
 *
 * Both send routes call this after their own checks and before
 * `engine.sendMessage`: the local `POST /api/sessions/:id/messages` and the
 * owning node's `POST /api/federation/sessions/:id/messages` (the hub relays a
 * peer's 200 body unchanged, so the hub needs no check of its own). The answer
 * is the #3124 denial shape, sent with HTTP 200, because the web turns
 * `ok: false` into a blocked bubble whose caption is `denied.outcome.title`, and
 * a 409 would read as a generic retryable failure.
 *
 * The refusal does not go through `MessageService`: nothing is stored, emitted
 * or pushed, and no in-thread notice is written. The list and header chip are
 * the durable signal. It runs whatever `HAPI_MESSAGE_HOOKS` says.
 */
import {
  resolveDenialOutcome,
  SESSION_FOLDER_GATE_ID,
  type GateDenialOutcome,
} from "@hapi/protocol";
import type { SyncEngine } from "../../sync/syncEngine";

/** The #3124 denial body for a prompt to a session whose folder is gone. */
export interface WorkingFolderDeniedBody {
  ok: false;
  denied: {
    hookId: typeof SESSION_FOLDER_GATE_ID;
    reason: "cwd_missing";
    outcome: GateDenialOutcome;
    params: { path: string };
  };
}

/** Build the refusal body for `path`; its `outcome.title` names the folder. */
export function workingFolderDeniedBody(path: string): WorkingFolderDeniedBody {
  return {
    ok: false,
    denied: {
      hookId: SESSION_FOLDER_GATE_ID,
      reason: "cwd_missing",
      outcome: resolveDenialOutcome(SESSION_FOLDER_GATE_ID, "cwd_missing", {
        path,
      }),
      params: { path },
    },
  };
}

/**
 * Read the session's folder at send time and answer the refusal body when it
 * is missing, or null to send as today. Another host's session, a session with
 * no folder, and a read that ends unknown answer null (the engine's check owns
 * those rules). A check that throws also answers null: the refusal fails open.
 */
export async function refuseWorkingFolderGoneSend(
  engine: Pick<SyncEngine, "checkWorkingFolderForSend">,
  sessionId: string
): Promise<WorkingFolderDeniedBody | null> {
  try {
    const folder = await engine.checkWorkingFolderForSend(sessionId);
    return folder.missing ? workingFolderDeniedBody(folder.path) : null;
  } catch {
    return null;
  }
}
