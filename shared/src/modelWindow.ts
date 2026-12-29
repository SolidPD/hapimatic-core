// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The context window of a Claude model, for one Hapimatic has never seen too
 * (issue #7428).
 *
 * Claude Code sizes a model from a table of its own. For an id that is not in
 * it, it assumes a window: 200,000 tokens before 2.1.323, 1,000,000 from then
 * on. Nobody asks here which ids that table holds: where Anthropic's live list
 * has the model, its window counts, whether Claude Code knows the model or not.
 * This module decides two things from facts its callers read, and does no I/O
 * itself:
 *
 *  - {@link planModelLaunch}: what a start of Claude Code gets so that it runs
 *    and compacts at the window the live catalog lists;
 *  - {@link resolveReportedWindow}: which window the app shows, when the number
 *    Claude Code reported can be such an assumption.
 *
 * It is the ONLY place that puts `[1m]` on a model id or names a value for
 * Claude Code's window variable (`modelWindow.test.ts` scans for a second one),
 * because the variable alone on an id an old Claude Code does not know is the
 * compaction storm of 2026-11-09.
 */
import { findCatalogModel, type ClaudeModelsResponse } from "./modelCatalog";

/** Claude Code's own compaction-window variable. */
export const CLAUDE_AUTO_COMPACT_WINDOW_ENV = "CLAUDE_CODE_AUTO_COMPACT_WINDOW";
/** Marks a value of the variable above as Hapimatic's: both hold the same text. */
export const HAPI_AUTO_COMPACT_WINDOW_ENV = "HAPI_AUTO_COMPACT_WINDOW";
/** The node's switch for the launch step: `0`, `false`, `no` or `off` ends it. */
export const HAPI_MODEL_WINDOW_PLAN_ENV = "HAPI_MODEL_WINDOW_PLAN";
export const CLAUDE_DISABLE_1M_CONTEXT_ENV = "CLAUDE_CODE_DISABLE_1M_CONTEXT";

export const ONE_MILLION_TOKENS = 1_000_000;
/** What Claude Code before 2.1.323 assumes for a model it does not know. */
export const ASSUMED_SMALL_WINDOW_TOKENS = 200_000;

const SUFFIX = "[1m]";
/**
 * From here on Claude Code assumes 1,000,000 for an id it does not know.
 * Published: https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md,
 * 2.1.323, "Changed the context window assumed for a model ID that Claude Code
 * doesn't recognize from 200K to 1M".
 */
const ASSUMES_1M_VERSION = "2.1.323";
/**
 * From here on a known 1M model compacts near 400,000 by default. Published: the
 * same change notes, 2.1.334, "near 400K on most current 1M models".
 */
const DEFAULT_400K_VERSION = "2.1.334";

/**
 * The models Anthropic publishes as running with a 1,000,000 window by default:
 * https://code.claude.com/docs/en/model-config, "Extended context", read on
 * 2026-12-22. It stands in where the live list cannot be read, as on a customer
 * machine that does not read it. A new model needs a row for such a machine only.
 */
export const PUBLISHED_1M_MODEL_IDS: readonly string[] = [
  ...["opus-4-7", "opus-4-8", "opus-5", "opus-5-5", "opus-5-6"],
  ...["sonnet-5", "sonnet-5-5", "sonnet-5-6", "haiku-5-5"],
  ...["fable-5", "fable-5-1", "fable-5-2"],
].map(name => `claude-${name}`);
/**
 * The same page: these two reach 1,000,000 only through `[1m]`, so Claude Code
 * runs them at 200,000 although the list has them at 1,000,000.
 */
const WINDOW_BY_CHOICE: ReadonlySet<string> = new Set([
  "claude-opus-4-6",
  "claude-sonnet-4-6",
]);
/** Short names always resolve to a model the installed Claude Code knows. */
const SHORT_NAMES: ReadonlySet<string> = new Set([
  "opus",
  "sonnet",
  "haiku",
  "fable",
]);

/** A model argument, lowercased: its id without `[1m]`, and whether it had it. */
export function splitModelPin(
  model: string | null | undefined
): { id: string; oneMillion: boolean } | undefined {
  let id = model?.trim().toLowerCase() ?? "";
  const oneMillion = id.endsWith(SUFFIX);
  while (id.endsWith(SUFFIX)) id = id.slice(0, -SUFFIX.length).trimEnd();
  return id ? { id, oneMillion } : undefined;
}

/** `claude-haiku-4-5-20251001` -> `claude-haiku-4-5`. */
export function undatedModelId(id: string): string {
  return id.replace(/-\d{8}$/, "");
}

const isPublished1M = (id: string): boolean =>
  PUBLISHED_1M_MODEL_IDS.includes(undatedModelId(id));

/** Opus 4.6 or Sonnet 4.6: a bare 200,000 is what they run at. */
export const isWindowByChoice = (id: string): boolean =>
  WINDOW_BY_CHOICE.has(undatedModelId(id));

/** `x.y.z` compared as numbers. An unreadable version is older than any. */
export function isVersionAtLeast(
  version: string | null | undefined,
  floor: string
): boolean {
  if (!version || !/^\d+\.\d+\.\d+$/.test(version)) return false;
  const [have, want] = [version, floor].map(v => v.split(".").map(Number));
  for (let i = 0; i < 3; i++) {
    if (have[i] !== want[i]) return have[i] > want[i];
  }
  return true;
}

/**
 * Whether Claude Code of this version gives an id it does not know 200,000. Only
 * there does a start send `[1m]`, so only there can the API refuse it. A version
 * that could not be read counts as older.
 */
export function assumesSmallWindow(
  version: string | null | undefined
): boolean {
  return !isVersionAtLeast(version, ASSUMES_1M_VERSION);
}

/** The window a list gives a model, by its exact, dated or undated id. */
export function catalogWindow(
  catalog: ClaudeModelsResponse | null | undefined,
  model: string | null | undefined
): number | undefined {
  const pin = splitModelPin(model);
  if (!catalog || !pin) return undefined;
  return findCatalogModel(catalog.models, pin.id)?.maxInputTokens;
}

/** The list's window, else 1,000,000 for a {@link PUBLISHED_1M_MODEL_IDS}. */
export function listedWindow(
  catalog: ClaudeModelsResponse | null | undefined,
  model: string | null | undefined
): number | undefined {
  return (
    catalogWindow(catalog, model) ??
    (isPublished1M(splitModelPin(model)?.id ?? "")
      ? ONE_MILLION_TOKENS
      : undefined)
  );
}

export interface ModelLaunchFacts {
  /** The node's switch ({@link HAPI_MODEL_WINDOW_PLAN_ENV}) is not off. */
  enabled: boolean;
  /** `CLAUDE_CODE_DISABLE_1M_CONTEXT` is set for this start. */
  oneMillionDisabled: boolean;
  /** The `--model` this start would get today; `undefined`: none. */
  model: string | undefined;
  /**
   * `ANTHROPIC_MODEL`, only when it decides the model of a start without
   * `--model` (no project, local or managed settings file names one).
   */
  envModel?: string;
  /** Claude Code's version; `null` when it could not be read. */
  version: string | null;
  /** "Compact at" is on. */
  compactAtOn: boolean;
  /** The user set a compaction window: in the environment or a settings file. */
  userWindow: boolean;
  /** Max, Ultra, Team, Enterprise or an API key: the 1M option is included. */
  oneMillionIncluded: boolean;
  /**
   * The API refused the 1M option for this account and this bare id. It counts
   * only where the option is sent ({@link assumesSmallWindow}).
   */
  refused: (id: string) => boolean;
}
export interface ModelLaunchPlan {
  /** The `--model` to use instead; absent: leave the arguments as they are. */
  model?: string;
  /** Add {@link windowEnv} to the child's environment. */
  setWindow: boolean;
  /** Why, for the log. */
  reason: string;
}

/** The two variables a plan with `setWindow` adds. */
export function windowEnv(plan: ModelLaunchPlan): Record<string, string> {
  if (!plan.setWindow) return {};
  const value = String(ONE_MILLION_TOKENS);
  return {
    [CLAUDE_AUTO_COMPACT_WINDOW_ENV]: value,
    [HAPI_AUTO_COMPACT_WINDOW_ENV]: value,
  };
}

/**
 * What one start of Claude Code gets: where the live list has the model at
 * 1,000,000, the compaction window for it, whether Claude Code knows the model or
 * not. Below 2.1.323 `[1m]` goes with it; Anthropic's page says that has no
 * effect on a model that runs at 1,000,000 by default. From 2.1.334 on a start
 * without an id gets the variable too, by the operator's decision to keep the
 * full million (pin-7t8bbe5hkt); Claude Code caps it at the model's own window.
 *
 * `readCatalog` is the hub's list for an id, or `null`. It is asked last, and
 * only when needed.
 */
export async function planModelLaunch(
  facts: ModelLaunchFacts,
  readCatalog: (id: string) => Promise<ClaudeModelsResponse | null>
): Promise<ModelLaunchPlan> {
  const nothing = (reason: string): ModelLaunchPlan => ({
    setWindow: false,
    reason,
  });
  if (!facts.enabled) return nothing("switched off");
  if (facts.oneMillionDisabled) return nothing("1M context is disabled");
  if (!facts.compactAtOn) return nothing("Compact at is off");

  const full = isVersionAtLeast(facts.version, DEFAULT_400K_VERSION);
  const alone = !assumesSmallWindow(facts.version);
  // No suffix is ever sent from 2.1.323 on, so there is nothing left to add.
  if (alone && facts.userWindow) return nothing("the user's own window stands");

  if (full && !facts.model) return { setWindow: true, reason: "own model" };
  const asked = facts.model ?? facts.envModel;
  const pin = splitModelPin(asked);
  if (!pin) return nothing("no model");
  if (full && SHORT_NAMES.has(pin.id)) {
    return { setWindow: true, reason: "short name" };
  }
  if (!pin.id.startsWith("claude-")) return nothing("not a Claude id");
  if (isWindowByChoice(pin.id)) return nothing("runs at 200,000 unless asked");
  if (alone && isPublished1M(pin.id)) {
    return { setWindow: true, reason: "a published 1M model" };
  }
  if (!alone && facts.refused(pin.id)) {
    return nothing("the 1M option was refused");
  }

  const catalog = await readCatalog(pin.id);
  if (!catalog || catalog.source === "fallback") return nothing("no catalog");
  const window = catalogWindow(catalog, pin.id);
  if (window === undefined) return nothing("not in the catalog");
  if (window < ONE_MILLION_TOKENS) return nothing("not a 1M model");
  if (alone) return { setWindow: true, reason: "a listed 1M model" };

  // Below 2.1.323: the suffix and the variable, always together.
  if (!pin.oneMillion && !facts.oneMillionIncluded) {
    return nothing("the plan does not include the 1M option");
  }
  return {
    ...(pin.oneMillion ? {} : { model: `${asked?.trim()}${SUFFIX}` }),
    setWindow: !facts.userWindow,
    reason: "a listed 1M model",
  };
}

/** Absent: the harness's own number. `unknown`: nobody knows the window. */
export type ContextWindowSource = "catalog" | "unknown";

export interface ReportedWindow {
  /** The model of the report; a `[1m]` in it means the window was asked for. */
  model: string | null | undefined;
  windowTokens: number;
  usedTokens?: number | null;
  /**
   * The wrapper's own word: `true`, the number is an assumption; `false`, it is a
   * fact. Absent from a wrapper that cannot tell, or is older than #7428.
   */
  guessed?: boolean | null;
  /** A compaction window is in force, so the session compacts at the setting. */
  compactsAtSetting?: boolean | null;
  launcherKind?: string | null;
}

/** `claude-<family>-<version>`, dated or not, as a family and a number to compare. */
function parseModelId(id: string): { family: string; ver: number } | null {
  const m = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?$/.exec(undatedModelId(id));
  return m && { family: m[1], ver: Number(m[2]) * 1000 + Number(m[3] ?? 0) };
}

/** Newer than the published models, or of a family that is not among them. */
function isNewerThanList(id: string): boolean {
  const model = parseModelId(id);
  if (!model) return false;
  const newest = PUBLISHED_1M_MODEL_IDS.map(parseModelId).reduce(
    (max, listed) =>
      listed?.family === model.family ? Math.max(max, listed.ver) : max,
    -1
  );
  return model.ver > newest;
}

/**
 * Whether a chosen model has a window of 200,000 by itself (#6113), so that a
 * session on it which reports 200,000 got what its user asked for: a Claude model
 * that is not published as a 1M model and is not newer than those. An id with
 * `[1m]` asked for the large window; an id of another form is not known. A new
 * model with a window of 200,000 reads as newer until the list has its generation.
 */
export function runsAtSmallWindow(model: string | null | undefined): boolean {
  const pin = splitModelPin(model);
  if (!pin || pin.oneMillion || !parseModelId(pin.id)) return false;
  return !isPublished1M(pin.id) && !isNewerThanList(pin.id);
}

/**
 * The window to show for a report of Claude Code: its own number, or the list's
 * when that number is an assumption, or none. Without the wrapper's word a bare
 * 200,000 counts as one: no model that runs at 1,000,000 by default answers it,
 * unless 1M context is switched off, and a new sdk wrapper says so.
 */
export function resolveReportedWindow(
  report: ReportedWindow,
  catalog: ClaudeModelsResponse | null | undefined
): { windowTokens?: number; source?: ContextWindowSource } {
  const own = { windowTokens: report.windowTokens };
  const pin = splitModelPin(report.model);
  if (pin && isWindowByChoice(pin.id)) return own;
  const bare200k =
    report.windowTokens === ASSUMED_SMALL_WINDOW_TOKENS && !pin?.oneMillion;
  if (!(report.guessed ?? bare200k)) return own;
  const listed = listedWindow(catalog, pin?.id);
  if (listed === undefined) {
    const assumed =
      report.guessed ||
      (report.usedTokens ?? 0) > report.windowTokens ||
      report.launcherKind === "tmux" ||
      report.launcherKind === "pty" ||
      (pin !== undefined && isNewerThanList(pin.id));
    return assumed ? { source: "unknown" } : own;
  }
  return {
    windowTokens: listed,
    ...(listed !== report.windowTokens && report.compactsAtSetting !== true
      ? { source: "catalog" as const }
      : {}),
  };
}
