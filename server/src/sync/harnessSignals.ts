// SPDX-License-Identifier: AGPL-3.0-only
import {
  COMPACTION_STORM_DEFAULT_COUNT,
  COMPACTION_STORM_DEFAULT_WINDOW_MS,
  HARNESS_ENV_COMPACTION_STORM_ALERT,
  HARNESS_ENV_COMPACTION_STORM_COUNT,
  HARNESS_ENV_COMPACTION_STORM_WINDOW_MS,
  HARNESS_ENV_MODEL_MISMATCH_ALERT,
  HARNESS_ENV_UNRECOGNIZED_MODEL_ALERT,
  type HarnessCompaction,
} from "@hapi/protocol";

// Harness signals, the pure half of the server authority (issue #6550): the
// config read from the server's env and the per-session compaction-storm
// tracker. `SyncEngine.handleHarnessSignal` owns the side effects.

export type HarnessSignalConfig = {
  /** Auto compactions within `windowMs` that open a storm episode. */
  count: number;
  windowMs: number;
  /** Kill switches: each detector is on unless its env value turns it off. */
  unrecognizedModel: boolean;
  modelMismatch: boolean;
  compactionStorm: boolean;
};

export const DEFAULT_HARNESS_SIGNAL_CONFIG: HarnessSignalConfig = {
  count: COMPACTION_STORM_DEFAULT_COUNT,
  windowMs: COMPACTION_STORM_DEFAULT_WINDOW_MS,
  unrecognizedModel: true,
  modelMismatch: true,
  compactionStorm: true,
};

/**
 * Bound on the compactions kept per session (the window normally holds few),
 * so also the highest storm count that can ever fire (AD-1, F4).
 */
export const COMPACTION_STORM_MAX_COUNT = 50;
const WINDOW_MIN_MS = 60_000;
const WINDOW_MAX_MS = 86_400_000;
const OFF_VALUES = new Set(["0", "false", "no", "off"]);

function switchOn(value: string | undefined): boolean {
  if (value === undefined) return true;
  return !OFF_VALUES.has(value.trim().toLowerCase());
}

function readInt(
  env: Record<string, string | undefined>,
  name: string,
  fallback: number,
  valid: (n: number) => boolean,
  warnings: string[]
): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const text = raw.trim();
  const n = /^\d+$/.test(text) ? Number(text) : Number.NaN;
  if (!Number.isSafeInteger(n) || !valid(n)) {
    warnings.push(
      `${name}=${JSON.stringify(raw)} is not valid; using the default ${fallback}`
    );
    return fallback;
  }
  return n;
}

/**
 * Reads the harness-signal config from an env map (pure). An invalid threshold
 * falls back to its default and adds one warning string (R6).
 */
export function readHarnessSignalConfig(
  env: Record<string, string | undefined>
): HarnessSignalConfig & { warnings: string[] } {
  const warnings: string[] = [];
  const count = readInt(
    env,
    HARNESS_ENV_COMPACTION_STORM_COUNT,
    COMPACTION_STORM_DEFAULT_COUNT,
    n => n >= 2 && n <= COMPACTION_STORM_MAX_COUNT,
    warnings
  );
  const windowMs = readInt(
    env,
    HARNESS_ENV_COMPACTION_STORM_WINDOW_MS,
    COMPACTION_STORM_DEFAULT_WINDOW_MS,
    n => n >= WINDOW_MIN_MS && n <= WINDOW_MAX_MS,
    warnings
  );
  return {
    count,
    windowMs,
    unrecognizedModel: switchOn(env[HARNESS_ENV_UNRECOGNIZED_MODEL_ALERT]),
    modelMismatch: switchOn(env[HARNESS_ENV_MODEL_MISMATCH_ALERT]),
    compactionStorm: switchOn(env[HARNESS_ENV_COMPACTION_STORM_ALERT]),
    warnings,
  };
}

/** How far in the future a compaction's `at` may be before it is dropped. */
export const COMPACTION_FUTURE_TOLERANCE_MS = 60_000;

export type StormCompaction = {
  at: number;
  preTokens?: number;
  postTokens?: number;
};

export type StormResult =
  | { fire: false }
  | { fire: true; compactions: StormCompaction[] };

type SessionStormState = {
  /** In-window auto compactions, keyed by uuid else by the raw `at`. */
  entries: Map<string, StormCompaction>;
  episodeOpen: boolean;
  /** The newest auto compaction seen, for the episode's close rule. */
  lastAutoAt: number | null;
  /** FR-2 (D1): the last fire, kept until `openEpisode` or the window lapses. */
  fired: { at: number; compactions: StormCompaction[] } | null;
};

/**
 * Counts automatic compactions per session in a sliding window (R4, R5).
 * `record` fires when the in-window count reaches `count` and no episode is
 * open. The caller opens the episode with `openEpisode` only after the storm
 * notice is written, so a failed write leaves it closed and the next signal
 * fires again (FR-1, F2). An open episode stays open while each new auto
 * compaction lands within `windowMs` of the previous one, and closes once
 * `windowMs` passes with none.
 */
export class CompactionStormTracker {
  private readonly sessions = new Map<string, SessionStormState>();

  constructor(private readonly getConfig: () => HarnessSignalConfig) {}

  record(
    sessionId: string,
    compactions: readonly HarnessCompaction[],
    now: number
  ): StormResult {
    const { count, windowMs } = this.getConfig();
    let state = this.sessions.get(sessionId);
    if (!state) {
      state = {
        entries: new Map(),
        episodeOpen: false,
        lastAutoAt: null,
        fired: null,
      };
      this.sessions.set(sessionId, state);
    }
    if (
      state.episodeOpen &&
      state.lastAutoAt !== null &&
      now - state.lastAutoAt > windowMs
    ) {
      state.episodeOpen = false;
    }
    const fresh = compactions
      .filter(
        c =>
          c.trigger === "auto" &&
          c.at <= now + COMPACTION_FUTURE_TOLERANCE_MS &&
          c.at >= now - windowMs
      )
      .sort((a, b) => a.at - b.at);
    for (const c of fresh) {
      const key = c.uuid !== undefined ? `u:${c.uuid}` : `t:${c.at}`;
      if (state.entries.has(key)) continue;
      if (
        state.episodeOpen &&
        state.lastAutoAt !== null &&
        c.at - state.lastAutoAt > windowMs
      ) {
        state.episodeOpen = false;
      }
      state.lastAutoAt =
        state.lastAutoAt === null ? c.at : Math.max(state.lastAutoAt, c.at);
      state.entries.set(key, {
        at: c.at,
        preTokens: c.preTokens,
        postTokens: c.postTokens,
      });
    }
    for (const [key, entry] of state.entries) {
      if (entry.at < now - windowMs) state.entries.delete(key);
    }
    while (state.entries.size > COMPACTION_STORM_MAX_COUNT) {
      const oldest = [...state.entries.entries()].sort(
        (a, b) => a[1].at - b[1].at
      )[0];
      if (!oldest) break;
      state.entries.delete(oldest[0]);
    }
    // FR-2 (D1): a fire whose notice is not written yet fires again within
    // the window of that fire, whatever has been pruned since, so a retry
    // judged by a later clock can never be counted delivered unshown.
    if (state.fired && !state.episodeOpen) {
      if (now - state.fired.at <= windowMs) {
        return { fire: true, compactions: state.fired.compactions };
      }
      state.fired = null;
    }
    if (state.entries.size === 0 && !state.episodeOpen) {
      this.sessions.delete(sessionId);
      return { fire: false };
    }
    if (state.episodeOpen || state.entries.size < count) return { fire: false };
    const snapshot = [...state.entries.values()].sort((a, b) => a.at - b.at);
    state.fired = { at: now, compactions: snapshot };
    return { fire: true, compactions: snapshot };
  }

  /** Opens the episode `record` fired for; call it once the notice is written. */
  openEpisode(sessionId: string): void {
    const state = this.sessions.get(sessionId);
    if (!state) return;
    state.episodeOpen = true;
    state.fired = null;
  }

  forget(sessionId: string): void {
    this.sessions.delete(sessionId);
  }
}
