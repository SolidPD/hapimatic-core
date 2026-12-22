// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Finalize-time PM spawn-roster reconciliation step (issue #2010).
 *
 * A fail-open sibling of `parseStep` / `enrichStep` / `costStep` in
 * `turnLifecycle`'s finalize chain. On finalize of a session whose node holds a
 * non-`complete` `pm_spawn_roster` row, it greps the just-finalized transcript
 * for that row's `completion_token` and, on a hit, flips the row to `complete`
 * server-side — so the `/project-manager-role` PM no longer needs a per-monitor-
 * tick transcript grep (the producer half of rp1-home#1069).
 *
 * **Token-scan lookup (Design B) + identity guard (#2074).** Rather than keying
 * the row lookup on a session id (`cc_session_id` / `hapi_session_id`), this step
 * checks EACH non-`complete` row's `completion_token` against the transcript text.
 * The session-id keys are unreliable AS A LOOKUP KEY cross-node: the PM's
 * enrichment PATCH is node-blind (it targets the PM's own hub, keyed on
 * `completion_token`), so a cross-node spawn's row — which the federation-aware
 * WRITE (the spawn-roster POST proxy) places on the spawned session's OWN node —
 * never receives `cc_session_id` there, and `hapi_session_id` is not set at POST.
 * The `completion_token` (`PMDONE-<24hex>`, 96-bit, UNIQUE) IS the natural
 * collision-free key, so the scan works identically same-node and cross-node with
 * no enrichment dependency.
 *
 * A unique token is NOT, however, a token that appears ONLY in its own session's
 * transcript — the distinction #2074 turned on. Design B originally assumed the
 * closer's terminal step was the sole emitter; in practice a spawning PM echoed a
 * peer's token into the PM's OWN status output, and the PM's turn-finalize then
 * flipped the peer's still-active row to `complete`. So the token remains the
 * LOOKUP key, and the session id is now used as a GUARD when present: a row
 * enriched with its peer's id may be completed only by that peer's own finalize.
 * An unenriched row (the cross-node case) keeps the token-only match — safe
 * because a hub-side PM finalize never sees the peer's node-B row at all.
 *
 * **Echo-proof wrapped emission (#2173).** A row can also be id-less for a
 * NON-cross-node reason: a same-node peer that errors on its first turn (a 529
 * Overloaded) BEFORE the PM's first enrichment poll leaves its row id-less, so the
 * #2074 guard's id-less carve-out no longer implies "cross-node, hub never sees it".
 * A spawning PM that echoes the bare token then false-completes that co-located row.
 * The fix: the closer emits the token behind the fixed `PM_COMPLETION_TOKEN_PREFIX`
 * wire prefix and this step matches ONLY that wrapped form — a bare mention in prose
 * is no longer a completion signal.
 *
 * **Cross-node mechanism.** The producer's federation-aware spawn-roster WRITE
 * lands a cross-node spawn's row on the spawned session's node; finalize runs on
 * that same node (its transcript is local there), so this step reconciles the row
 * node-locally and the hub reads completion via the existing
 * `/api/federation/.../spawn-roster` aggregate.
 *
 * **Universal parser untouched (R2).** The PM-specific high-entropy token is read
 * FROM the roster row, never baked into the universal Sub-C `parseStep` grammar.
 *
 * **Fail-open (R3).** Any failure (missing/unreadable transcript, store throw)
 * degrades to a no-op and NEVER aborts finalize. `runFinalizeSteps` already wraps
 * every step in its own try/catch; this module adds a localized guard for
 * defense-in-depth (mirrors `safeOpenEnrich`).
 *
 * **Cost (R-perf).** The transcript is read ONLY when ≥1 non-`complete` row
 * exists on this node that the finalizing session may complete, so a non-PM
 * finalize pays one SELECT and nothing else (a scan of a small table:
 * `status != 'complete'` cannot use `idx_pm_roster_status`). The read is a
 * chunked forward scan, never a whole-file string (#6264): finalize runs on the
 * server's only event loop. Since #7448 it covers the transcript's last 64 MiB
 * (`TRANSCRIPT_TAIL_SCAN_MAX_BYTES`), because a weeks-old session's transcript
 * runs to 2 GB, and a whole scan of a file that size took up to 40 s, at each
 * turn end while a row was open. #6264's rule "results unchanged" therefore holds
 * except for a word further back than 64 MiB (Lead PM, 2026-12-22). A closer
 * writes its word in the last lines of a turn, and this step runs at the end of
 * that same turn, so the word is in the file's last bytes then.
 */

import type { PmSpawnRosterRecord } from "@hapi/protocol";

import type { ErrorLogger } from "../logging/errorLogger";
import type { PmRosterStore } from "../store/turns/pmRosterStore";
import {
  findNeedlesInFile,
  isMissingFileError,
  TRANSCRIPT_TAIL_SCAN_MAX_BYTES,
  type TranscriptCapHit,
} from "./transcript/transcriptReader";
import type { FinalizeStep, FinalizeStepContext } from "./turnLifecycle";

/**
 * The echo-proof wire prefix the closer's terminal step emits immediately before a
 * spawn-roster completion token. The reconciler matches the token ONLY in this
 * wrapped form ("PM-COMPLETION-TOKEN: <token>"), so a spawning PM merely mentioning
 * a peer's bare token in prose (the #2074 / #2173 echo vector) can no longer be
 * mistaken for a genuine emission.
 *
 * 🔴 CROSS-REPO WIRE CONTRACT (issue #2173, Path B). This exact byte string MUST
 * equal the prefix the rp1-home issue-closer emits at its terminal step
 * (~/.claude/skills/issue-closer/SKILL.md, Step 16e). Changing it requires a
 * lockstep change to that closer, deployed to every machine BEFORE this matcher
 * tightens: the closer-emits-wrapped change is backward-compatible with the old
 * bare-substring matcher (the wrapped line still contains the bare token as a
 * substring), but this matcher is NOT backward-compatible with a bare emission.
 */
export const PM_COMPLETION_TOKEN_PREFIX = "PM-COMPLETION-TOKEN: ";

/** #7448: a search this slow or slower writes a line; it blocks the whole hub. */
export const SLOW_SEARCH_WARN_MS = 1000;

/**
 * Build the issue #2010 `pmReconcileStep` for the finalize seam. Closes over the
 * `PmRosterStore` (and an optional logger), mirroring the `createParseStep` /
 * `createEnrichStep` factory shape. The returned step is a pure side-effecting
 * `FinalizeStep` — it sets roster status and returns no column enrichment (`{}`).
 */
export function createPmReconcileStep(
  pmRoster: PmRosterStore,
  errorLogger?: ErrorLogger | null
): FinalizeStep {
  // #7448: the transcripts whose limit line is written. The hub builds one step
  // per process, so a transcript gets one line per process.
  const limitLogged = new Set<string>();
  return (ctx: FinalizeStepContext) => {
    try {
      // A token hit is necessary but NOT sufficient (#2074): keep only the rows
      // this session may complete, BEFORE reading (#6264) — a PM whose rows all
      // carry their peers' ids then never reads its own long transcript.
      const rows = pmRoster
        .getReconcilable()
        .filter(row => finalizingSessionMayComplete(row, ctx));
      // Common case for non-PM sessions: nothing to reconcile — skip the read.
      if (rows.length === 0) return {};

      const startedAt = performance.now();
      const search = findEmittedTokens(ctx, rows);
      const searchMs = Math.round(performance.now() - startedAt);
      if (search === null) return {}; // no readable transcript: fail-open no-op

      for (const row of rows) {
        if (!search.emitted.has(row.completionToken)) continue;
        pmRoster.setStatus({
          completionToken: row.completionToken,
          status: "complete",
        });
      }

      // #7448: the lines come AFTER the rows, because a log that throws lands in
      // this `try`'s catch and would leave a found row open. No completion word
      // in either.
      if (searchMs >= SLOW_SEARCH_WARN_MS) {
        errorLogger?.warn(
          `#7448 searching the transcript for completion words took ${searchMs} ms for session ${ctx.hapiSessionId}`,
          {
            category: "spawn-roster",
            sessionId: ctx.hapiSessionId,
            context: { searchMs, rowsSearched: rows.length },
          }
        );
      }
      const { capHit } = search;
      if (capHit !== undefined && !limitLogged.has(capHit.path)) {
        const openRows = rows.length - search.emitted.size;
        const recorded = errorLogger?.log(
          "warn",
          `#7448 the completion words of ${openRows} open roster row(s) were not found in the last ${TRANSCRIPT_TAIL_SCAN_MAX_BYTES / (1024 * 1024)} MiB of a larger transcript, session ${ctx.hapiSessionId}`,
          {
            category: "spawn-roster",
            sessionId: ctx.hapiSessionId,
            context: { ...capHit, openRows },
          }
        );
        // `false` = the logger's rate limit dropped the line (#5739): leave the
        // transcript unrecorded, so the next turn end tries again.
        if (recorded !== false) limitLogged.add(capHit.path);
      }
    } catch (error) {
      // Fail-open (defense-in-depth; runFinalizeSteps also guards each step).
      errorLogger?.error("pmReconcileStep failed (degraded)", {
        category: "spawn-roster",
        sessionId: ctx.hapiSessionId,
        context: {
          error: error instanceof Error ? error.message : String(error),
        },
      });
    }
    // Pure side-effecting step — contributes NO finalize-column enrichment.
    return {};
  };
}

/**
 * Whether the just-finalized session is allowed to complete `row` (#2074).
 *
 * A token hit alone does NOT prove the finalizing session is the peer that
 * earned the token: a spawning PM that echoed a peer's token into its OWN status
 * output produces a hit on the PM's finalize while the peer is still working.
 *
 * When the row carries its peer's id — the same-node case, where the PM's
 * node-blind enrichment PATCH lands on the shared node — that id must match the
 * finalizing session. When the row carries NO peer id — the cross-node case,
 * where the peer's node-B row never received the node-blind PATCH — the
 * token-only match stands: the false-match cannot occur there (a hub-side PM
 * finalize never sees the peer's node-B row), and gating on a never-populated id
 * would strand every cross-node row `spawned` forever.
 *
 * `hapi_session_id` is the load-bearing key — it shares the UUID space with
 * `ctx.hapiSessionId`. (`pm_session_id` does NOT: it holds a session TAG, so a
 * guard keyed on it would compile, typecheck, and be silently inert.)
 */
function finalizingSessionMayComplete(
  row: PmSpawnRosterRecord,
  ctx: FinalizeStepContext
): boolean {
  // An id-less row is the cross-node case — nothing to match against, so the
  // pre-#2074 token-only behavior stands.
  if (!row.hapiSessionId && !row.ccSessionId) return true;
  return (
    (row.hapiSessionId != null && row.hapiSessionId === ctx.hapiSessionId) ||
    (row.ccSessionId != null && row.ccSessionId === ctx.event.ccSessionId)
  );
}

/**
 * The completion tokens of `rows` that the last 64 MiB of the just-finalized
 * session's transcript hold in their wrapped emission form, and `capHit` when
 * that limit left bytes unread and a token was not found. The closer's token
 * may be emitted in any turn, and this runs at the end of each one. #6264 kept
 * the search over the whole file; since #7448 (Lead PM, 2026-12-22) a word
 * further back than 64 MiB, or cut by that edge, is not found. That takes a
 * word its own turn's end did not turn into `complete` (a hub restart skips this
 * step, and so does an account switch or a relaunch whose interrupt does not get
 * through in 1.5 s; the read or the write failed) or a row registered or
 * reopened later, and then more than 64 MiB written after the word: such a row
 * stays open. Its manager's own check still reads the whole transcript, but only
 * of a session on the manager's own node.
 *
 * Echo-proof match (#2173): the needle is `PM_COMPLETION_TOKEN_PREFIX + token`,
 * NOT the bare token — a bare mention (a PM echoing a peer's token into its own
 * status output) must NOT count as a genuine emission. The prefix + token is
 * JSON-safe, so a raw byte match needs no escaping.
 *
 * Trusts the finalize event's `transcriptPath`, which the CLI turn reporter
 * already resolved against the correct (account-isolation-aware) config dir at
 * turn-open. Returns `null` on a missing path or file (fail-open). Any other
 * read error is rethrown, so the step's catch logs it (#6264) — it still never
 * aborts finalize.
 */
function findEmittedTokens(
  ctx: FinalizeStepContext,
  rows: PmSpawnRosterRecord[]
): { emitted: Set<string>; capHit?: TranscriptCapHit } | null {
  const main = ctx.event.transcriptPath;
  if (!main) return null;
  const needles = rows.map(row =>
    Buffer.from(PM_COMPLETION_TOKEN_PREFIX + row.completionToken)
  );
  try {
    let capHit: TranscriptCapHit | undefined;
    const found = findNeedlesInFile(main, needles, undefined, {
      maxBytes: TRANSCRIPT_TAIL_SCAN_MAX_BYTES,
      onCapHit: hit => {
        capHit = hit;
      },
    });
    return {
      emitted: new Set([...found].map(i => rows[i].completionToken)),
      capHit,
    };
  } catch (error) {
    if (isMissingFileError(error)) return null;
    throw error;
  }
}
