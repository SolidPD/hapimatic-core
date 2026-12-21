// SPDX-License-Identifier: AGPL-3.0-only
import { access } from "node:fs/promises";
import { Hono } from "hono";
import { z } from "zod";
import type { WebAppEnv } from "../../middleware/auth";
import type { FederationDeps } from "./shared";
import { checkCallerNamespace, checkFederationToken } from "./shared";
import type { TrackingReceiverDeps } from "./billableTrackingReceivers";
import { logAndJson } from "../routeErrorHelper";
import type { ArchiveOutcome } from "../../../sync/sessionLifecycleOps";
import { archiveResponseBody } from "../pinRouteHelpers";
import {
  forwardedProtectedSeatConfirm,
  protectedSeatRefusalResponse,
  runMaybeForwardedConfirmed,
} from "../protectedSeatGuard";
import {
  isProtectedSeatRefusal,
  ProtectedSeatRefusal,
  seatIsGuarded,
} from "../../../sync/protectedSeat";
import { spawnForPeer } from "./peerSpawn";
import {
  dismissPendingSpawn,
  getFederationPendingSpawn,
  markSpawnFailed,
} from "../../../sync/pendingSpawns";
import { spawnFailedNotification } from "../../../notifications/producerNotifications";
import {
  BillableSwitchBranchClaimWireSchema,
  defineCapability,
  FederationSpawnStatusSchema,
  SpawnTrackingAnswerSchema,
  type BillableSwitchBranchClaim,
  type SpawnTrackingAnswer,
} from "@hapi/protocol";
import { cataloged } from "../../../capabilities/cataloged";
import {
  generateStoredFilename,
  isSafeUploadFilename,
  uploadServeHeaders,
  verifyWrittenFile,
  logUploadAudit,
  MAX_FILE_SIZE,
} from "../upload";

export function createSessionLifecycleRoutes(
  deps: FederationDeps & TrackingReceiverDeps
): Hono<WebAppEnv> {
  const app = new Hono<WebAppEnv>();

  // ─── Schemas for permission federation routes ───
  const federationDecisionSchema = z.enum([
    "approved",
    "approved_for_session",
    "denied",
    "abort",
  ]);

  const federationApproveBodySchema = z.object({
    mode: z.string().optional(),
    allowTools: z.array(z.string()).optional(),
    decision: federationDecisionSchema.optional(),
    answers: z.record(z.string(), z.array(z.string())).optional(),
    // #6606 R18: the entry hub read `X-Hapi-Session-Id` and adds this; any
    // other value is an invalid body. A peer on an older build drops the key.
    answeredBy: z.enum(["session"]).optional(),
  });

  const federationDenyBodySchema = z.object({
    decision: federationDecisionSchema.optional(),
  });

  // ─── Node-to-node endpoint: POST /federation/sessions/:id/archive ─
  app.post(
    "/federation/sessions/:id/archive",
    cataloged(
      defineCapability({
        id: "session-lifecycle.federation-archive",
        domain: "session-lifecycle",
        surface: "rest",
        description:
          "Archive (disconnect) one session on this node, preserving it for later reconnect.",
        whenToUse: "When a user archives a session that lives on this node.",
        invocation: {
          kind: "rest",
          method: "POST",
          path: "/api/federation/sessions/:id/archive",
        },
        auth: "federation-token",
        riskTier: "mutating",
        availability: { scope: "operator" },
      })
    ),
    async c => {
      if (!checkFederationToken(deps, c.req.header("authorization"))) {
        return c.json({ error: "Unauthorized" }, 401);
      }

      const engine = deps.getSyncEngine();
      if (!engine) {
        return c.json({ error: "Not connected" }, 503);
      }

      const sessionId = c.req.param("id");
      // Peer-incoming RPC: bypasses SessionService by design — see server/CLAUDE.md § "SessionService Audience Boundary"
      const session = engine.getSession(sessionId);
      if (!session) {
        return c.json({ error: "Session not found" }, 404);
      }
      // #1097 / #5240: re-assert the caller's namespace before the active
      // check, so another namespace's session reads as not found, never as
      // inactive.
      const nsCheck = checkCallerNamespace(c, session);
      if (nsCheck) return nsCheck;
      if (!session.active) {
        return c.json({ error: "Session is inactive" }, 409);
      }

      // #7405 (R12): a protected seat without the forwarded confirm is refused
      // HERE, before the try below, which reads any throw as a done archive;
      // the hub then keeps the session active.
      if (
        seatIsGuarded(session) &&
        !forwardedProtectedSeatConfirm(c, session)
      ) {
        return protectedSeatRefusalResponse(
          c,
          new ProtectedSeatRefusal(session, "archive")
        );
      }
      return runMaybeForwardedConfirmed(
        c,
        { engine, errorLogger: deps.errorLogger ?? null },
        session,
        "archive",
        "POST /api/federation/sessions/:id/archive",
        async () => {
          // #5655: what an archive of a folder-gone session did, for the hub to relay.
          let outcome: ArchiveOutcome | undefined;
          try {
            // #1603: federation peer-archive is a TERMINAL archive — reap window B.
            // #2245 [2245-4]: ALSO pass preserveForReconnect so window A is tagged
            // `@hapi_archive` (parity with the local archive at sessions.ts:494-496).
            // Without it, a cross-node archive left window A untagged, so the #2245
            // recovery guard could not recognize it and this node's daemon restart
            // would resurrect the archived session.
            outcome = await engine.archiveSession(sessionId, {
              reapRemoteWindow: true,
              preserveForReconnect: true,
            });
          } catch (err) {
            // #7405 (R12): a refusal is never a done archive.
            if (isProtectedSeatRefusal(err)) throw err;
            // archiveSession may throw if the CLI's killSession RPC handler
            // isn't registered (e.g. test harness or already-exited process).
            // The session is still marked inactive by handleSessionEnd, so
            // we log the error but treat it as a successful archive.
            deps.errorLogger?.warn(
              `[Federation] archiveSession error for ${sessionId}`,
              {
                category: "federation-archive-session",
                stack: err instanceof Error ? err.stack : null,
                context: { sessionId },
              }
            );
          }
          // #6454: the open pins the session asked, for the hub to relay.
          return c.json(
            archiveResponseBody(
              engine.pins,
              sessionId,
              deps.pinsEnabled === true,
              outcome
            )
          );
        }
      );
    }
  );

  // ─── Node-to-node endpoint: POST /federation/sessions/:id/abort ─
  app.post(
    "/federation/sessions/:id/abort",
    cataloged(
      defineCapability({
        id: "session-lifecycle.federation-abort",
        domain: "session-lifecycle",
        surface: "rest",
        description:
          "Abort the running Claude process for one session on this node.",
        whenToUse:
          "When a user stops a running session that lives on this node.",
        invocation: {
          kind: "rest",
          method: "POST",
          path: "/api/federation/sessions/:id/abort",
        },
        auth: "federation-token",
        riskTier: "mutating",
        availability: { scope: "operator" },
      })
    ),
    async c => {
      if (!checkFederationToken(deps, c.req.header("authorization"))) {
        return c.json({ error: "Unauthorized" }, 401);
      }

      const engine = deps.getSyncEngine();
      if (!engine) {
        return c.json({ error: "Not connected" }, 503);
      }

      const sessionId = c.req.param("id");
      const session = engine.getSession(sessionId);
      if (!session) {
        return c.json({ error: "Session not found" }, 404);
      }
      // #1097 / #5240: namespace before the active check, as in archive.
      const nsCheck = checkCallerNamespace(c, session);
      if (nsCheck) return nsCheck;
      if (!session.active) {
        return c.json({ error: "Session is inactive" }, 409);
      }

      return runMaybeForwardedConfirmed(
        c,
        { engine, errorLogger: deps.errorLogger ?? null },
        session,
        "abort",
        "POST /api/federation/sessions/:id/abort",
        async () => {
          try {
            // Peer-incoming RPC: bypasses SessionService by design — see server/CLAUDE.md § "SessionService Audience Boundary"
            await engine.abortSession(sessionId);
          } catch (err) {
            // #7405 (R13): a protected-seat refusal is 403, never a 500.
            if (isProtectedSeatRefusal(err)) {
              return protectedSeatRefusalResponse(c, err);
            }
            return logAndJson(c, err, 500, {
              errorLogger: deps.errorLogger ?? null,
              category: "federation-abort-session",
              fallbackMessage: "Failed to abort session",
              context: { sessionId },
            });
          }
          return c.json({ ok: true });
        }
      );
    }
  );

  // ─── Node-to-node endpoint: POST /federation/sessions/:id/permissions/:requestId/approve ─
  app.post(
    "/federation/sessions/:id/permissions/:requestId/approve",
    cataloged(
      defineCapability({
        id: "model-permission.federation-permission-approve",
        domain: "model-permission",
        surface: "rest",
        description:
          "Approve a pending permission request for one session on this node.",
        whenToUse:
          "When a user approves a remote session's tool-permission or approval prompt.",
        invocation: {
          kind: "rest",
          method: "POST",
          path: "/api/federation/sessions/:id/permissions/:requestId/approve",
        },
        auth: "federation-token",
        riskTier: "mutating",
        availability: { scope: "operator" },
      })
    ),
    async c => {
      if (!checkFederationToken(deps, c.req.header("authorization"))) {
        return c.json({ error: "Unauthorized" }, 401);
      }

      const engine = deps.getSyncEngine();
      if (!engine) {
        return c.json({ error: "Not connected" }, 503);
      }

      const sessionId = c.req.param("id");
      const requestId = c.req.param("requestId");
      const session = engine.getSession(sessionId);
      if (!session) {
        return c.json({ error: "Session not found" }, 404);
      }
      // #1097 / #5411: re-assert the caller's namespace right after the
      // existence check, before any state check, lookup or side effect, so
      // another namespace's session reads as not found.
      const nsCheck = checkCallerNamespace(c, session);
      if (nsCheck) return nsCheck;
      if (!session.active) {
        return c.json({ error: "Session is inactive" }, 409);
      }

      const json = await c.req.json().catch(() => null);
      const parsed = federationApproveBodySchema.safeParse(json ?? {});
      if (!parsed.success) {
        return c.json({ error: "Invalid body" }, 400);
      }

      const requests = session.agentState?.requests ?? null;
      if (!requests || !requests[requestId]) {
        return c.json({ error: "Request not found" }, 404);
      }

      const mode = parsed.data.mode as
        | "default"
        | "acceptEdits"
        | "bypassPermissions"
        | "plan"
        | undefined;
      const allowTools = parsed.data.allowTools;
      const decision = parsed.data.decision;
      const answers = parsed.data.answers;
      const answeredBy = parsed.data.answeredBy;

      try {
        const declined = await engine.approvePermission(
          sessionId,
          requestId,
          mode,
          allowTools,
          decision,
          answers,
          answeredBy
        );
        // #6606 round 9 (F4): the CLI declined the answer set; say so.
        if (declined) {
          return c.json(
            { error: "Answers declined", reason: declined.reason },
            422
          );
        }
        return c.json({ ok: true });
      } catch (error) {
        return logAndJson(c, error, 500, {
          errorLogger: deps.errorLogger ?? null,
          category: "federation-approve-permission",
          fallbackMessage: "Failed to approve permission",
        });
      }
    }
  );

  // ─── Node-to-node endpoint: POST /federation/sessions/:id/permissions/:requestId/deny ─
  app.post(
    "/federation/sessions/:id/permissions/:requestId/deny",
    cataloged(
      defineCapability({
        id: "model-permission.federation-permission-deny",
        domain: "model-permission",
        surface: "rest",
        description:
          "Deny a pending permission request for one session on this node.",
        whenToUse:
          "When a user denies a remote session's tool-permission prompt.",
        invocation: {
          kind: "rest",
          method: "POST",
          path: "/api/federation/sessions/:id/permissions/:requestId/deny",
        },
        auth: "federation-token",
        riskTier: "mutating",
        availability: { scope: "operator" },
      })
    ),
    async c => {
      if (!checkFederationToken(deps, c.req.header("authorization"))) {
        return c.json({ error: "Unauthorized" }, 401);
      }

      const engine = deps.getSyncEngine();
      if (!engine) {
        return c.json({ error: "Not connected" }, 503);
      }

      const sessionId = c.req.param("id");
      const requestId = c.req.param("requestId");
      const session = engine.getSession(sessionId);
      if (!session) {
        return c.json({ error: "Session not found" }, 404);
      }
      // #1097 / #5411: re-assert the caller's namespace right after the
      // existence check, before any state check, lookup or side effect, so
      // another namespace's session reads as not found.
      const nsCheck = checkCallerNamespace(c, session);
      if (nsCheck) return nsCheck;
      if (!session.active) {
        return c.json({ error: "Session is inactive" }, 409);
      }

      const requests = session.agentState?.requests ?? null;
      if (!requests || !requests[requestId]) {
        return c.json({ error: "Request not found" }, 404);
      }

      const json = await c.req.json().catch(() => null);
      const parsed = federationDenyBodySchema.safeParse(json ?? {});
      if (!parsed.success) {
        return c.json({ error: "Invalid body" }, 400);
      }

      try {
        await engine.denyPermission(sessionId, requestId, parsed.data.decision);
        return c.json({ ok: true });
      } catch (error) {
        return logAndJson(c, error, 500, {
          errorLogger: deps.errorLogger ?? null,
          category: "federation-deny-permission",
          fallbackMessage: "Failed to deny permission",
        });
      }
    }
  );

  // ─── Node-to-node endpoint: POST /federation/sessions/:id/reconnect ─
  // Fire-and-forget: validates the session then kicks off reconnect
  // asynchronously.  The hub's rapidPollUntilActive discovers the real
  // active state; we don't block on the (potentially 30s+) spawn RPC.
  app.post(
    "/federation/sessions/:id/reconnect",
    cataloged(
      defineCapability({
        id: "session-lifecycle.federation-reconnect",
        domain: "session-lifecycle",
        surface: "rest",
        description:
          "Reconnect (resume) one session on this node; runs asynchronously.",
        whenToUse:
          "When a user reconnects a disconnected session that lives on this node.",
        invocation: {
          kind: "rest",
          method: "POST",
          path: "/api/federation/sessions/:id/reconnect",
        },
        auth: "federation-token",
        riskTier: "mutating",
        availability: { scope: "operator" },
      })
    ),
    async c => {
      if (!checkFederationToken(deps, c.req.header("authorization"))) {
        return c.json({ error: "Unauthorized" }, 401);
      }

      const engine = deps.getSyncEngine();
      if (!engine) {
        return c.json({ error: "Not connected" }, 503);
      }

      const sessionId = c.req.param("id");
      const session = engine.getSession(sessionId);
      if (!session) {
        return c.json({ error: "Session not found" }, 404);
      }
      // #1097 / #5411: re-assert the caller's namespace right after the
      // existence check, before any state check, lookup or side effect, so
      // another namespace's session reads as not found.
      const nsCheck = checkCallerNamespace(c, session);
      if (nsCheck) return nsCheck;
      if (session.active) {
        return c.json({ error: "Session is already active" }, 400);
      }

      // #1778: PROACTIVE CWD-gone pre-check (mirrors the #1364 archiveSession guard).
      //
      // The respawn below is deliberately fire-and-forget — a healthy --resume can
      // take 30s+ and the hub's rapidPollUntilActive discovers the real active
      // state. But that means a TERMINAL failure (the session's worktree was
      // deleted out from under it) was previously only `console.error`d here while
      // the hub returned {ok:true} → reconnectOnNode reported success → the client
      // spun on a never-arriving "active" state until timeout (the bug this fixes).
      //
      // A missing cwd is cheap to detect (one fs.access) and is terminal — respawn
      // can never succeed. Detect it synchronously and return a real terminal error
      // (502, code "cwd_missing") so reconnectOnNode surfaces it across the
      // federation boundary, achieving parity with the local reconnect path. The
      // fire-and-forget for the HEALTHY respawn case is preserved below (Fallback
      // Preservation Rule — this only short-circuits the already-doomed case).
      const reconnectCwd = session.metadata?.path;
      if (reconnectCwd) {
        try {
          await access(reconnectCwd);
        } catch {
          engine.markSessionOrphaned(sessionId, "cwd-missing");
          return c.json(
            {
              error: `Session working directory no longer exists: ${reconnectCwd}`,
              code: "cwd_missing",
            },
            502
          );
        }
      }

      // Issue #5819: a session another node placed here on one of this node's
      // keys may not reconnect on that key once its owner unshares it. Answer
      // synchronously (the #1778 shape above) so the asking node sees the
      // refusal instead of { ok: true } and a spinner; the healthy respawn below
      // stays fire-and-forget (Fallback Preservation Rule).
      const placementRefusal = await engine.apiKeyPlacementRefusal(session);
      if (placementRefusal) {
        return c.json(
          { error: placementRefusal.message, code: placementRefusal.code },
          placementRefusal.code === "api_key_not_shared" ? 409 : 404
        );
      }

      // Kick off reconnect in the background — don't await.
      void engine.reconnectSession(sessionId).then(result => {
        if (result.type === "error") {
          console.error(
            `[Federation] Background reconnect failed for ${sessionId}: ${result.message}`
          );
        }
      });

      // Return immediately — the session ID stays the same on reconnect.
      return c.json({ ok: true, newSessionId: sessionId });
    }
  );

  // ─── Node-to-node endpoint: POST /federation/sessions/:id/branch ──
  // Creates a new session that forks the conversation history from the parent.
  // Unlike reconnect, this creates a NEW session ID.
  app.post(
    "/federation/sessions/:id/branch",
    cataloged(
      defineCapability({
        id: "session-lifecycle.federation-branch",
        domain: "session-lifecycle",
        surface: "rest",
        description:
          "Fork one session's conversation history into a new session on this node.",
        whenToUse:
          "When a user branches a remote session to explore an alternative path.",
        invocation: {
          kind: "rest",
          method: "POST",
          path: "/api/federation/sessions/:id/branch",
        },
        auth: "federation-token",
        riskTier: "mutating",
        availability: { scope: "operator" },
      })
    ),
    async c => {
      if (!checkFederationToken(deps, c.req.header("authorization"))) {
        return c.json({ error: "Unauthorized" }, 401);
      }

      const engine = deps.getSyncEngine();
      if (!engine) {
        return c.json({ error: "Not connected" }, 503);
      }

      const sessionId = c.req.param("id");
      const session = engine.getSession(sessionId);
      if (!session) {
        return c.json({ error: "Session not found" }, 404);
      }
      // #1097 / #5411: re-assert the caller's namespace right after the
      // existence check, before any state check, lookup or side effect, so
      // another namespace's session reads as not found.
      const nsCheck = checkCallerNamespace(c, session);
      if (nsCheck) return nsCheck;

      // Parse optional branch label
      let branchLabel: string | undefined;
      // #6778 PR-C (Task 15b): the hub's claim, its actor recorded on the start
      // row. It never carries `inheritClaim`, so a branch that arrives over the
      // hop always waits (ruling 5); an older hub sends none, which waits too.
      let claim: BillableSwitchBranchClaim = {};
      try {
        const body = await c.req.json();
        if (body && typeof body.branchLabel === "string") {
          branchLabel = body.branchLabel;
        }
        const parsed = BillableSwitchBranchClaimWireSchema.safeParse(
          body?.claim
        );
        if (parsed.success) claim = parsed.data;
      } catch {
        // Empty body is fine
      }

      // Branch is async and may take a while — await it since the hub
      // needs the new session ID to return to the client.
      const result = await engine.branchSession(sessionId, branchLabel, claim);
      if (result.type === "success") {
        return c.json({ ok: true, newSessionId: result.newSessionId });
      }
      // Issue #5819: the key of a cross-node placement is no longer shared.
      if (result.code === "api_key_not_shared") {
        return c.json({ error: result.message, code: result.code }, 409);
      }

      return c.json({ error: result.message }, 500);
    }
  );

  // ─── Node-to-node endpoint: DELETE /federation/sessions/:id ──────
  app.delete(
    "/federation/sessions/:id",
    cataloged(
      defineCapability({
        id: "session-lifecycle.federation-delete-session",
        domain: "session-lifecycle",
        surface: "rest",
        description: "Delete one inactive or orphaned session on this node.",
        whenToUse:
          "When a user deletes a session that lives on this node (it must be archived or inactive first).",
        invocation: {
          kind: "rest",
          method: "DELETE",
          path: "/api/federation/sessions/:id",
        },
        auth: "federation-token",
        riskTier: "destructive",
        availability: { scope: "operator" },
      })
    ),
    async c => {
      if (!checkFederationToken(deps, c.req.header("authorization"))) {
        return c.json({ error: "Unauthorized" }, 401);
      }

      const engine = deps.getSyncEngine();
      if (!engine) {
        return c.json({ error: "Not connected" }, 503);
      }

      const sessionId = c.req.param("id");
      const session = engine.getSession(sessionId);
      if (!session) {
        return c.json({ error: "Session not found" }, 404);
      }
      // #1097 / #5240: namespace before the active check, as in archive.
      const nsCheck = checkCallerNamespace(c, session);
      if (nsCheck) return nsCheck;
      // #1443: orphaned sessions (CWD gone) bypass the active-check — federation
      // parity with the hub DELETE route. The peer received this proxied delete
      // for a local session it owns; orphan state is local to its SyncEngine.
      if (session.active && !engine.isSessionOrphaned(sessionId)) {
        return c.json(
          { error: "Cannot delete active session. Archive it first." },
          409
        );
      }

      return runMaybeForwardedConfirmed(
        c,
        { engine, errorLogger: deps.errorLogger ?? null },
        session,
        "delete",
        "DELETE /api/federation/sessions/:id",
        async () => {
          try {
            // Peer-incoming RPC: bypasses SessionService by design — see server/CLAUDE.md § "SessionService Audience Boundary"
            // #6210: answer once the record is gone; tmux + worktree cleanup finish
            // in the background. A hub bulk delete sends one of these per session
            // with a 10 s timeout, and 55 awaited worktree cleanups held 53 of the
            // answers for 40 s, so the hub reported deletes the peer then completed.
            await engine.deleteSession(sessionId, { detachCleanup: true });
            return c.json({ ok: true });
          } catch (err) {
            // #7405 (R13): a protected-seat refusal is 403, never a 500.
            if (isProtectedSeatRefusal(err)) {
              return protectedSeatRefusalResponse(c, err);
            }
            return logAndJson(c, err, 500, {
              errorLogger: deps.errorLogger ?? null,
              category: "federation-delete-session",
              fallbackMessage: "Failed to delete session",
              context: { sessionId },
            });
          }
        }
      );
    }
  );

  // ─── Node-to-node endpoint: POST /federation/sessions/:id/upload ─
  // Receives proxied file uploads from the hub for sessions on this node.
  app.post(
    "/federation/sessions/:id/upload",
    cataloged(
      defineCapability({
        id: "files-git.federation-upload",
        domain: "files-git",
        surface: "rest",
        description:
          "Receive a proxied file upload into one session's uploads directory on this node.",
        whenToUse:
          "When a user attaches a file to a session that lives on this node.",
        invocation: {
          kind: "rest",
          method: "POST",
          path: "/api/federation/sessions/:id/upload",
        },
        auth: "federation-token",
        riskTier: "mutating",
        availability: { scope: "operator" },
        probe: "skip",
      })
    ),
    async c => {
      if (!checkFederationToken(deps, c.req.header("authorization"))) {
        return c.json({ error: "Unauthorized" }, 401);
      }

      const engine = deps.getSyncEngine();
      if (!engine) {
        return c.json({ error: "Not connected" }, 503);
      }

      const sessionId = c.req.param("id");
      const session = engine.getSession(sessionId);
      if (!session) {
        return c.json({ error: "Session not found" }, 404);
      }
      // #1097 / #5411: re-assert the caller's namespace right after the
      // existence check, before any state check, lookup or side effect, so
      // another namespace's session reads as not found.
      const nsCheck = checkCallerNamespace(c, session);
      if (nsCheck) return nsCheck;
      if (!session.active) {
        return c.json({ error: "Session is inactive" }, 409);
      }

      const cwd = session.metadata?.path;
      if (!cwd) {
        return c.json(
          { success: false, error: "Session has no working directory" },
          400
        );
      }

      // Parse multipart form data
      const body = await c.req.parseBody();
      const file = body["file"];

      if (!file || !(file instanceof File)) {
        return c.json({ success: false, error: "No file provided" }, 400);
      }

      // Validate file size — shared MAX_FILE_SIZE from upload.ts (issue #2030;
      // single source of truth, no local redefinition to drift).
      if (file.size > MAX_FILE_SIZE) {
        return c.json(
          {
            success: false,
            error: `File too large. Maximum size is ${MAX_FILE_SIZE / 1024 / 1024}MB`,
          },
          400
        );
      }

      // Issue #6497 (U1a): no type check, as on the main upload route. Any
      // file type is accepted; the stored name and the serving rule keep it safe.

      // Read file content
      const arrayBuffer = await file.arrayBuffer();
      const buffer = Buffer.from(arrayBuffer);

      // Generate stored filename using shared helper
      const storedName = generateStoredFilename(file.name, buffer);

      // Create UserFileUploads directory if needed
      const { join } = await import("node:path");
      const { mkdir, writeFile, rm } = await import("node:fs/promises");
      const { existsSync } = await import("node:fs");
      const uploadsDir = join(cwd, "UserFileUploads");
      if (!existsSync(uploadsDir)) {
        await mkdir(uploadsDir, { recursive: true });
      }

      // Write file to disk with post-write verification (issue #1442).
      // Identical hardening to the primary upload route (see upload.ts). This is
      // the proxied/remote-node write path used by worktree + multi-node sessions
      // — both sites shared the same vulnerable `writeFile -> success` pattern, so
      // both apply verifyWrittenFile + logUploadAudit via the shared helpers.
      const filePath = join(uploadsDir, storedName);
      const fileExists = existsSync(filePath);
      const relativePath = `UserFileUploads/${storedName}`;
      const auditBase = {
        sessionId: session.id,
        cwd,
        originalName: file.name,
        storedName,
        bytesIn: buffer.length,
        site: "federation" as const,
      };

      if (!fileExists) {
        await writeFile(filePath, buffer);
        const persisted = await verifyWrittenFile(filePath, buffer.length);
        if (!persisted) {
          await rm(filePath, { force: true }).catch(() => {});
          logUploadAudit(deps.errorLogger, {
            ...auditBase,
            dedupSkip: false,
            postStatOk: false,
          });
          return c.json(
            {
              success: false,
              error: "Upload verification failed: persisted size mismatch",
            },
            500
          );
        }
      } else {
        let persisted = await verifyWrittenFile(filePath, buffer.length);
        if (!persisted) {
          await writeFile(filePath, buffer);
          persisted = await verifyWrittenFile(filePath, buffer.length);
          if (!persisted) {
            await rm(filePath, { force: true }).catch(() => {});
            logUploadAudit(deps.errorLogger, {
              ...auditBase,
              dedupSkip: true,
              postStatOk: false,
            });
            return c.json(
              {
                success: false,
                error: "Upload verification failed: persisted size mismatch",
              },
              500
            );
          }
        }
      }

      logUploadAudit(deps.errorLogger, {
        ...auditBase,
        dedupSkip: fileExists,
        postStatOk: true,
      });

      return c.json({
        success: true,
        file: {
          name: file.name,
          storedName,
          path: relativePath,
          size: file.size,
          type: file.type,
        },
      });
    }
  );

  // ─── Node-to-node endpoint: GET /federation/sessions/:id/upload/:filename ─
  // Serves uploaded files from a session's UserFileUploads directory.
  app.get(
    "/federation/sessions/:id/upload/:filename",
    cataloged(
      defineCapability({
        id: "files-git.federation-upload-serve",
        domain: "files-git",
        surface: "rest",
        description:
          "Serve a previously uploaded file from one session's uploads directory on this node.",
        whenToUse:
          "When the hub fetches an attachment belonging to a remote session.",
        invocation: {
          kind: "rest",
          method: "GET",
          path: "/api/federation/sessions/:id/upload/:filename",
        },
        auth: "federation-token",
        riskTier: "mutating",
        availability: { scope: "operator" },
        probe: "skip",
      })
    ),
    async c => {
      if (!checkFederationToken(deps, c.req.header("authorization"))) {
        return c.json({ error: "Unauthorized" }, 401);
      }

      const engine = deps.getSyncEngine();
      if (!engine) {
        return c.json({ error: "Not connected" }, 503);
      }

      const sessionId = c.req.param("id");
      const session = engine.getSession(sessionId);
      if (!session) {
        return c.json({ error: "Session not found" }, 404);
      }
      // #1097 / #5411: re-assert the caller's namespace right after the
      // existence check, before any state check, lookup or side effect, so
      // another namespace's session reads as not found.
      const nsCheck = checkCallerNamespace(c, session);
      if (nsCheck) return nsCheck;

      const cwd = session.metadata?.path;
      if (!cwd) {
        return c.json({ error: "Session has no working directory" }, 400);
      }

      const filename = c.req.param("filename");
      if (!isSafeUploadFilename(filename)) {
        return c.json({ error: "Invalid filename" }, 400);
      }

      const { join } = await import("node:path");
      const { readFile } = await import("node:fs/promises");
      const { existsSync } = await import("node:fs");

      const filePath = join(cwd, "UserFileUploads", filename);
      if (!existsSync(filePath)) {
        return c.json({ error: "File not found" }, 404);
      }

      const data = await readFile(filePath);

      // #6497 (R3): the one serving rule shared with the local route and the
      // hub proxy: only images and PDFs inline, everything else a download with
      // a sandbox CSP.
      return new Response(data, {
        headers: uploadServeHeaders(filename, data.length),
      });
    }
  );

  // ─── Node-to-node endpoint: POST /federation/sessions/:id/uploads/delete ─
  // Receives proxied notes-attachment file deletes from the hub for sessions on
  // this node (issue #1075). Idempotent; see the hub route's OR5 ref-counting TODO.
  app.post(
    "/federation/sessions/:id/uploads/delete",
    cataloged(
      defineCapability({
        id: "files-git.federation-uploads-delete",
        domain: "files-git",
        surface: "rest",
        description:
          "Delete uploaded attachment files for one session on this node.",
        whenToUse: "When a user removes attachments from a remote session.",
        invocation: {
          kind: "rest",
          method: "POST",
          path: "/api/federation/sessions/:id/uploads/delete",
        },
        auth: "federation-token",
        riskTier: "destructive",
        availability: { scope: "operator" },
      })
    ),
    async c => {
      if (!checkFederationToken(deps, c.req.header("authorization"))) {
        return c.json({ error: "Unauthorized" }, 401);
      }

      const engine = deps.getSyncEngine();
      if (!engine) {
        return c.json({ error: "Not connected" }, 503);
      }

      const sessionId = c.req.param("id");
      const session = engine.getSession(sessionId);
      if (!session) {
        return c.json({ error: "Session not found" }, 404);
      }
      // #1097 / #5411: re-assert the caller's namespace right after the
      // existence check, before any state check, lookup or side effect, so
      // another namespace's session reads as not found.
      const nsCheck = checkCallerNamespace(c, session);
      if (nsCheck) return nsCheck;

      const cwd = session.metadata?.path;
      if (!cwd) {
        return c.json({ error: "Session has no working directory" }, 400);
      }

      const parsed = (await c.req.json().catch(() => null)) as {
        filenames?: unknown;
      } | null;
      const filenames = parsed?.filenames;
      if (!Array.isArray(filenames)) {
        return c.json(
          { error: "Invalid body: expected { filenames: string[] }" },
          400
        );
      }

      const { join } = await import("node:path");
      const { rm } = await import("node:fs/promises");
      let deleted = 0;
      for (const filename of filenames) {
        if (typeof filename !== "string" || !isSafeUploadFilename(filename)) {
          return c.json({ error: "Invalid filename" }, 400);
        }
        await rm(join(cwd, "UserFileUploads", filename), { force: true });
        deleted += 1;
      }

      return c.json({ ok: true, deleted });
    }
  );

  // ─── Node-to-node endpoint: POST /federation/sessions/bulk-delete ─
  app.post(
    "/federation/sessions/bulk-delete",
    cataloged(
      defineCapability({
        id: "session-lifecycle.federation-bulk-delete",
        domain: "session-lifecycle",
        surface: "rest",
        description:
          "Delete multiple inactive sessions on this node in one request.",
        whenToUse: "When a user bulk-deletes sessions that live on this node.",
        invocation: {
          kind: "rest",
          method: "POST",
          path: "/api/federation/sessions/bulk-delete",
        },
        auth: "federation-token",
        riskTier: "destructive",
        availability: { scope: "operator" },
      })
    ),
    async c => {
      if (!checkFederationToken(deps, c.req.header("authorization"))) {
        return c.json({ error: "Unauthorized" }, 401);
      }

      const engine = deps.getSyncEngine();
      if (!engine) {
        return c.json({ error: "Not connected" }, 503);
      }

      const body = await c.req.json().catch(() => null);
      const parsed = z
        .object({ ids: z.array(z.string().uuid()).min(1).max(100) })
        .safeParse(body);

      if (!parsed.success) {
        return c.json({ error: "Invalid body" }, 400);
      }

      // Delete each session individually (no namespace constraint for federation)
      let deleted = 0;
      let skipped = 0;
      for (const id of parsed.data.ids) {
        const session = engine.getSession(id);
        // #1443: orphaned sessions bypass the active-check (bulk federation
        // parity with SessionCache.deleteSessions).
        if (!session || (session.active && !engine.isSessionOrphaned(id))) {
          skipped++;
          continue;
        }
        try {
          await engine.deleteSession(id);
          deleted++;
        } catch {
          skipped++;
        }
      }

      return c.json({ ok: true, deleted, skipped });
    }
  );

  // ─── Node-to-node endpoint: POST /federation/spawn ──────────────
  // Fire-and-forget: validates the request and machine availability, then
  // kicks off the spawn asynchronously.  The hub's polling discovers the
  // new session; we don't block on the (potentially 30s+) daemon RPC.
  app.post(
    "/federation/spawn",
    cataloged(
      defineCapability({
        id: "federation.spawn",
        domain: "federation",
        surface: "rest",
        description:
          "Spawn a new Claude session on this node on behalf of the hub; runs asynchronously.",
        whenToUse:
          "When a user creates a session targeted at this node's machine.",
        invocation: {
          kind: "rest",
          method: "POST",
          path: "/api/federation/spawn",
        },
        auth: "federation-token",
        riskTier: "mutating",
        availability: { scope: "operator" },
        probe: "skip",
      })
    ),
    c => spawnForPeer(c, deps, "plain")
  );

  // ─── Node-to-node endpoint: POST /federation/spawn-api-key (issue #5127) ──
  // The same peer spawn for a session bound to an API key stored on another
  // node (D21). It confirms the key with its home BEFORE it accepts, so a
  // refusal reaches the hub's caller at once; after that it is
  // /federation/spawn. An older node has no such path and answers 404, which
  // the hub reports as "needs updating" rather than retrying on
  // /federation/spawn (that would drop the key and bill the default).
  app.post(
    "/federation/spawn-api-key",
    cataloged(
      defineCapability({
        id: "federation.spawn-api-key",
        domain: "federation",
        surface: "rest",
        description:
          "Spawn a Claude session on this node bound to an API key stored on another node; the key is confirmed with its home before the spawn is accepted.",
        whenToUse:
          "When a user creates a session on this node that bills an API key kept in another node's vault.",
        invocation: {
          kind: "rest",
          method: "POST",
          path: "/api/federation/spawn-api-key",
        },
        auth: "federation-token",
        riskTier: "mutating",
        availability: { scope: "operator" },
        probe: "skip",
      })
    ),
    c => spawnForPeer(c, deps, "api-key")
  );

  // ─── Node-to-node endpoint: POST /federation/spawn-status (issue #933) ─
  // Receives spawn result callbacks from remote nodes. On failure, emits
  // an SSE event so the client's pending-spawn stub shows an error
  // immediately instead of waiting for the 120s timeout.
  app.post(
    "/federation/spawn-status",
    cataloged(
      defineCapability({
        id: "federation.spawn-status",
        domain: "federation",
        surface: "rest",
        description:
          "Receive a spawn-result callback from a remote node and surface it to the client.",
        whenToUse:
          "When a peer reports the outcome of a spawn this node requested.",
        invocation: {
          kind: "rest",
          method: "POST",
          path: "/api/federation/spawn-status",
        },
        auth: "federation-token",
        riskTier: "mutating",
        availability: { scope: "operator" },
      })
    ),
    async c => {
      if (!checkFederationToken(deps, c.req.header("authorization"))) {
        return c.json({ error: "Unauthorized" }, 401);
      }

      const body = await c.req.json().catch(() => null);
      const parsed = FederationSpawnStatusSchema.safeParse(body);
      if (!parsed.success) {
        return c.json({ error: "Invalid body" }, 400);
      }

      const {
        nodeId,
        directory,
        spawnCorrelationId,
        success,
        sessionId,
        error,
        code,
      } = parsed.data;
      // #6778 PRC-R9: the owning node's answer, read with its strict schema
      // here; a value this hub cannot read is left out, never forwarded raw.
      let trackingStart: SpawnTrackingAnswer | undefined;
      if (parsed.data.trackingStart !== undefined) {
        const answer = SpawnTrackingAnswerSchema.safeParse(
          parsed.data.trackingStart
        );
        if (answer.success) trackingStart = answer.data;
        else {
          console.warn(
            `[Federation] spawn-status from ${nodeId}: a trackingStart answer this hub cannot read was left out (spawnCorrelationId: ${spawnCorrelationId ?? "none"})`
          );
        }
      }

      // Issue #2150: the placeholder this hub registered when it proxied the
      // spawn (webClient.ts). It is the ONLY source of the caller's namespace —
      // this route is federation-token-authed and has none — and of the node the
      // hub proxied to, which is stamped in preference to the peer's self-report
      // (#4461's hub-canonical identity rule; a hub `nodes[].id` can differ from
      // the peer's own nodeId, e.g. "sl7" vs "SL7").
      const pending = spawnCorrelationId
        ? getFederationPendingSpawn(spawnCorrelationId)
        : undefined;
      const registry = deps.getNodeRegistry();
      const hubNodeId = pending?.nodeId ?? nodeId;
      const nodeLabel =
        registry?.getNodeIdentity(hubNodeId)?.nodeLabel ?? pending?.nodeLabel;

      if (!success && error) {
        // R1: flip the hub-side placeholder so CLI pollers of
        // /federation/all-sessions read the peer's error + code. Issue #5696:
        // `flipped` is true only on the spawning→failed transition.
        const flipped =
          pending && spawnCorrelationId
            ? markSpawnFailed(spawnCorrelationId, error, code)
            : false;

        // Emit SSE event so the web UI can call markSpawnFailed() on the
        // matching pending-spawn stub. Issue #2150 (K-4497-1 §1): stamped with
        // the CALLER's namespace — without one `SSEManager.shouldSend` drops it
        // for every connection. With no placeholder there is no namespace to
        // stamp, and DEFAULT_NAMESPACE is never substituted (it would leak the
        // directory and error text across namespaces): the event is broadcast
        // as before and the log below records why no browser gets it.
        const sseManager = deps.getSseManager();
        if (sseManager) {
          sseManager.broadcast({
            type: "federation-spawn-failed",
            nodeId: hubNodeId,
            directory,
            spawnCorrelationId: spawnCorrelationId ?? null,
            error,
            ...(code ? { code } : {}),
            ...(nodeLabel ? { nodeLabel } : {}),
            ...(pending ? { namespace: pending.namespace } : {}),
          });
        }

        // Issue #5696: the inbox row, written HERE on the hub. The peer raises
        // none: it has no caller namespace, and its row would reach this hub's
        // browser a second time through the event bridge
        // (`shouldForwardBridgeEvent` in federation/nodeRegistry.ts). Only on
        // the transition, so a repeated callback adds no second row
        // (`spawn-failed` never coalesces). After the broadcast, so a
        // notification fault never suppresses the SSE.
        if (pending && spawnCorrelationId && flipped) {
          deps.getSyncEngine()?.notifyUser({
            ...spawnFailedNotification({
              placeholderId: spawnCorrelationId,
              directory,
              error,
              code,
              spawnCorrelationId,
              nodeId: hubNodeId,
              nodeLabel,
            }),
            namespace: pending.namespace,
          });
        }

        console.warn(
          `[Federation] Spawn failed on node ${nodeId}${code ? ` (${code})` : ""}: ${error} (dir: ${directory}, spawnCorrelationId: ${spawnCorrelationId ?? "none"})`
        );
        if (!pending) {
          console.warn(
            `[Federation] spawn-status failure from ${nodeId} has no hub placeholder (spawnCorrelationId: ${spawnCorrelationId ?? "none"}) — no caller namespace, so no browser receives it`
          );
        }
      } else if (success && sessionId) {
        // [#2147 Quick Win #1] Act on the SUCCESS callback the remote already
        // sends (notifyOriginatingHub POSTs {success:true, sessionId, ...}). Trigger
        // an immediate targeted poll of the spawning node so the hub discovers the
        // new session ~1 poll-RTT after Claude is alive, instead of waiting up to a
        // full pollIntervalMs periodic poll (measured BEFORE: mean ~3.4s on a 10s
        // interval, up to the interval). Hub-only, zero schema change, zero extra
        // remote load. AUGMENTS (never replaces) the single post-accept pollNode +
        // the periodic loop — Fallback Preservation Rule (saga #293→#370→#494).
        // pollNode then emits the session-added nudge that carries discovery to the
        // browser.
        //
        // Issue #2150 (K-4497-1 §2): once that poll SETTLES, drop the hub-side
        // placeholder and broadcast `federation-spawn-succeeded` to the caller,
        // so a consumer that acts on it finds the session in the hub cache. The
        // dismiss is the settle: without it the placeholder would sit in
        // /federation/all-sessions as a stale "spawning" row until its TTL. The
        // poll is chained, never awaited — the peer's callback aborts at 5s
        // (shared.ts). No placeholder → no caller namespace → no success event.
        const settle = () => {
          if (!pending || !spawnCorrelationId) return;
          dismissPendingSpawn(spawnCorrelationId);
          deps.getSseManager()?.broadcast({
            type: "federation-spawn-succeeded",
            nodeId: hubNodeId,
            directory,
            spawnCorrelationId,
            sessionId,
            ...(nodeLabel ? { nodeLabel } : {}),
            namespace: pending.namespace,
            ...(trackingStart ? { trackingStart } : {}),
          });
        };
        // The peer's self-reported id first (the pre-#2150 poll target), then
        // the node the hub proxied to.
        const pollNodeId = [nodeId, hubNodeId].find(id =>
          registry?.hasNode(id)
        );
        if (registry && pollNodeId) {
          void registry
            .pollNodeById(pollNodeId, "spawn-status")
            .catch(err => {
              console.warn(
                `[Federation] spawn-status success poll failed for ${pollNodeId}:`,
                err
              );
            })
            .finally(settle);
        } else {
          settle();
        }
      }

      return c.json({ ok: true });
    }
  );

  return app;
}
