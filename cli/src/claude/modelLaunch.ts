// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Issue #7428: the last step before a Claude child starts. It reads the facts
 * `planModelLaunch` (`@hapi/protocol` modelWindow) decides on and applies the
 * plan to the child's arguments and environment. The user's own pick (raw model,
 * metadata, mode hash, picker) never changes, and nothing here fails a start.
 */
import { readFile, readdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import {
  ASSUMED_SMALL_WINDOW_TOKENS,
  CLAUDE_AUTO_COMPACT_WINDOW_ENV,
  CLAUDE_DISABLE_1M_CONTEXT_ENV,
  HAPI_MODEL_WINDOW_PLAN_ENV,
  ONE_MILLION_TOKENS,
  assumesSmallWindow,
  catalogWindow,
  formatUnrecognizedModelNotice,
  isWindowByChoice,
  listedWindow,
  planModelLaunch,
  splitModelPin,
  windowEnv,
  type ClaudeModelsResponse,
  type ModelLaunchPlan,
} from "@hapi/protocol";
import { fetchClaudeModels } from "@/api/api";
import type { Metadata } from "@/api/types";
import { logger } from "@/ui/logger";
import {
  boundAccountIncludesOneMillion,
  findModelArg,
} from "./accountTokenInjection";
import { readHarnessProgram, type HarnessProgram } from "./harnessProgram";
import { isInheritedOwnWindow } from "./launcherShared";
import { getDefaultClaudeCodePath } from "./sdk/utils";
import type { ContextUsagePayload } from "./sdk/types";
import { wrapperClaudeDir } from "./testInstanceConfigDir";
import type { HarnessSignalReporter } from "./utils/harnessSignals";
import { resolveSessionCompactionEnv } from "./utils/sessionCompaction";
import {
  adoptWindowRefusal,
  processWindowRefusals,
  refusalCovers,
  sessionWindowRefusals,
  type WindowRefusal,
  type WindowRefusals,
} from "./windowRefusal";

type ChildEnv = Record<string, string> | undefined;

// ---------------------------------------------------------------- the catalog

const CATALOG_MEMORY_MS = 10 * 60_000;
let remembered: { at: number; list: ClaudeModelsResponse } | null = null;

/** The hub's list for a model. Only a real list that holds it is remembered. */
async function readCatalog(id: string): Promise<ClaudeModelsResponse | null> {
  if (
    remembered &&
    Date.now() - remembered.at < CATALOG_MEMORY_MS &&
    catalogWindow(remembered.list, id) !== undefined
  ) {
    return remembered.list;
  }
  const list = await fetchClaudeModels(id);
  if (
    list &&
    list.source !== "fallback" &&
    catalogWindow(list, id) !== undefined
  ) {
    remembered = { at: Date.now(), list };
  }
  return list;
}

/**
 * Whether "Compact at" is on, read once per session, as the percentage in its
 * settings file is. An editor process names each of its sessions in `childEnv`.
 */
const compactAtOn = new Map<string | undefined, boolean>();
/** The wrapper's own read. Without it the start of the first child reads. */
export const noteCompactAt = (on: boolean): void =>
  void compactAtOn.set(undefined, on);
function isCompactAtOn(session: string | undefined): boolean {
  const on = compactAtOn.get(session) ?? resolveSessionCompactionEnv() !== null;
  compactAtOn.set(session, on);
  return on;
}

/** Models Claude Code gave 200,000 with the window variable alone, by program. */
const windowIgnored = new Set<string>();
/** Models whose "not recognized" marker already has its log row. */
const markerLogged = new Set<string>();
/** Models the running Claude Code printed that marker for, by bare id. */
const unrecognized = new Set<string>();

const programModelKey = (
  program: HarnessProgram | null,
  model: string | undefined
): string => `${program?.path ?? ""}\0${splitModelPin(model)?.id ?? ""}`;

/** Forgets the list and what a start showed. */
export function resetModelLaunchMemory(): void {
  remembered = null;
  compactAtOn.clear();
  windowIgnored.clear();
  markerLogged.clear();
  unrecognized.clear();
}

// ------------------------------------------------------------ the settings files

const MANAGED_SETTINGS_DIR =
  process.platform === "darwin"
    ? "/Library/Application Support/ClaudeCode"
    : process.platform === "win32"
      ? "C:\\Program Files\\ClaudeCode"
      : "/etc/claude-code";

interface ClaudeSettings {
  model?: unknown;
  autoCompactWindow?: unknown;
  modelSettings?: Record<string, { autoCompactWindow?: unknown } | null> | null;
  env?: Record<string, unknown> | null;
}

/** An absent, unreadable or broken file says nothing. */
async function readClaudeSettings(file: string): Promise<ClaudeSettings> {
  try {
    const parsed: unknown = JSON.parse(await readFile(file, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

const text = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() !== "" ? value : undefined;

/** A window as Claude Code reads it (200000, "200k", "1M"); `NaN`: unreadable. */
function toTokens(value: unknown): number {
  const m = /^(\d+(?:\.\d+)?)([km]?)$/i.exec(String(value).trim());
  const unit = { k: 1_000, m: 1_000_000 }[m?.[2]?.toLowerCase() ?? ""] ?? 1;
  return m ? Number(m[1]) * unit : NaN;
}

const windowsIn = (s: ClaudeSettings): number[] =>
  [
    s.autoCompactWindow,
    ...Object.values(s.modelSettings ?? {}).map(m => m?.autoCompactWindow),
    text(s.env?.[CLAUDE_AUTO_COMPACT_WINDOW_ENV]),
  ]
    .filter(value => value != null)
    .map(toTokens);

export interface ClaudeSettingsFacts {
  /** The auto-compact windows the files name: the user's own stand. */
  windows: number[];
  /** A project, local or managed file names a model (F2). */
  projectNamesModel: boolean;
  /** `ANTHROPIC_MODEL` of the user's file; it outranks the launch environment. */
  userEnvModel: string | undefined;
  /** A file sets `CLAUDE_CODE_DISABLE_1M_CONTEXT`. */
  disablesOneMillion: boolean;
}

/** What the settings files a child will read say about its model and window. */
export async function readClaudeSettingsFacts(
  configDir: string,
  cwd: string,
  managedDir: string = MANAGED_SETTINGS_DIR
): Promise<ClaudeSettingsFacts> {
  const userFile = join(configDir, "settings.json");
  const dropIns = join(managedDir, "managed-settings.d");
  const others = [
    join(cwd, ".claude", "settings.json"),
    join(cwd, ".claude", "settings.local.json"),
    join(managedDir, "managed-settings.json"),
    ...(await readdir(dropIns).catch(() => [] as string[]))
      .filter(name => name.endsWith(".json"))
      .map(name => join(dropIns, name)),
  ];
  // In the home folder the project's file IS the user's file.
  const real = (file: string): Promise<string> =>
    realpath(file).catch(() => file);
  const userPath = await real(userFile);
  const paths = await Promise.all(others.map(real));
  const [user, ...rest] = await Promise.all(
    [userFile, ...others.filter((_, i) => paths[i] !== userPath)].map(
      readClaudeSettings
    )
  );
  return {
    windows: [user!, ...rest].flatMap(windowsIn),
    projectNamesModel: rest.some(
      s =>
        text(s.model) !== undefined ||
        text(s.env?.ANTHROPIC_MODEL) !== undefined
    ),
    userEnvModel: text(user!.env?.ANTHROPIC_MODEL),
    disablesOneMillion: [user!, ...rest].some(s =>
      isOnWord(text(s.env?.[CLAUDE_DISABLE_1M_CONTEXT_ENV]))
    ),
  };
}

// -------------------------------------------------------------------- the plan

const isOffWord = (value: string | undefined): boolean =>
  ["0", "false", "no", "off"].includes(value?.trim().toLowerCase() ?? "");
/** Set to anything but an off word. */
const isOnWord = (value: string | undefined): boolean =>
  value !== undefined && !isOffWord(value);

interface LaunchInput {
  /** The `--model` this start gets today; `undefined`: none. */
  model: string | undefined;
  /** What the launcher sets for the child, over the wrapper's environment. */
  childEnv: ChildEnv;
  cwd: string;
  refused: WindowRefusal | null;
  /** A Stop: it ends the wait, and the start goes as it is. */
  signal?: AbortSignal;
}

interface Decision {
  plan: ModelLaunchPlan;
  /** Ours or the user's compaction window is in force in the child. */
  windowInForce: boolean;
  /** 1M context is switched off for the child, so its 200,000 is a fact. */
  oneMillionOff: boolean;
  /** The compaction windows the user set for it. */
  userWindows: readonly number[];
}
const UNPLANNED = {
  windowInForce: false,
  oneMillionOff: false,
  userWindows: [],
};

/** The plan, or nothing at once when the signal fires first. */
async function decide(
  input: LaunchInput,
  program: HarnessProgram | null
): Promise<Decision> {
  const { signal } = input;
  const decision = decideWithFacts(input, program);
  if (!signal) return decision;
  const stop = Promise.withResolvers<Decision>();
  const onStop = (): void => {
    logger.debug("[model-window] stopped: the start goes as it is");
    stop.resolve({
      ...UNPLANNED,
      plan: { setWindow: false, reason: "stopped" },
    });
  };
  if (signal.aborted) onStop();
  else signal.addEventListener("abort", onStop, { once: true });
  try {
    return await Promise.race([stop.promise, decision]);
  } finally {
    signal.removeEventListener("abort", onStop);
  }
}

/** Never rejects. */
async function decideWithFacts(
  input: LaunchInput,
  program: HarnessProgram | null
): Promise<Decision> {
  try {
    const env: NodeJS.ProcessEnv = { ...process.env, ...input.childEnv };
    const settings = await readClaudeSettingsFacts(
      input.childEnv?.CLAUDE_CONFIG_DIR ?? wrapperClaudeDir(),
      input.cwd
    );
    const inherited = text(env[CLAUDE_AUTO_COMPACT_WINDOW_ENV]);
    const userWindows = [
      ...settings.windows,
      ...(inherited !== undefined && !isInheritedOwnWindow(env)
        ? [toTokens(inherited)]
        : []),
    ];
    const userWindow = userWindows.length > 0;
    const oneMillionOff =
      settings.disablesOneMillion ||
      isOnWord(text(env[CLAUDE_DISABLE_1M_CONTEXT_ENV]));
    let plan = await planModelLaunch(
      {
        enabled: !isOffWord(env[HAPI_MODEL_WINDOW_PLAN_ENV]),
        oneMillionDisabled: oneMillionOff,
        model: input.model,
        envModel: settings.projectNamesModel
          ? undefined
          : (settings.userEnvModel ?? text(env.ANTHROPIC_MODEL)),
        version: program?.version ?? null,
        compactAtOn: isCompactAtOn(input.childEnv?.HAPI_SESSION_ID),
        userWindow,
        oneMillionIncluded: await boundAccountIncludesOneMillion(),
        refused: id => refusalCovers(input.refused, id),
      },
      readCatalog
    );
    if (
      plan.setWindow &&
      !plan.model &&
      windowIgnored.has(programModelKey(program, input.model))
    ) {
      plan = {
        setWindow: false,
        reason: "Claude Code gave it 200,000 with the window variable alone",
      };
    }
    logger.debug(
      `[model-window] model=${input.model ?? "none"} claude=${program?.version ?? "unread"}: ` +
        `${plan.model ? `sent as ${plan.model}` : "sent as it is"}, ` +
        `window ${plan.setWindow ? "set" : "not set"} (${plan.reason})`
    );
    return {
      plan,
      windowInForce: plan.setWindow || userWindow,
      oneMillionOff,
      userWindows,
    };
  } catch (error) {
    logger.debug(
      `[model-window] the start goes as it is: ${error instanceof Error ? error.message : String(error)}`
    );
    return {
      ...UNPLANNED,
      plan: { setWindow: false, reason: "the facts could not be read" },
    };
  }
}

/** The id of a suffix that came from us, without it; else `null`. */
const suffixedByUs = (plan: ModelLaunchPlan): string | null =>
  splitModelPin(plan.model)?.id ?? null;

const plannedEnv = (
  childEnv: ChildEnv,
  plan: ModelLaunchPlan
): Record<string, string> => ({ ...childEnv, ...windowEnv(plan) });

// ----------------------------------------------------------- tmux, pty and local

export interface TerminalLaunch {
  args: string[];
  /** `childEnv` with what the plan adds. */
  env: Record<string, string>;
  /** The model whose `[1m]` came from us, without it. */
  suffixedModel: string | null;
  /** `true` when a compaction window is in force; else there is no word. */
  compactsAtSetting: () => true | undefined;
}

function withModelArg(args: string[], model: string): string[] {
  const next = [...args];
  const found = findModelArg(args);
  if (found) {
    next[found.at] = found.joined ? `--model=${model}` : model;
    return next;
  }
  const end = args.indexOf("--");
  next.splice(end < 0 ? args.length : end, 0, "--model", model);
  return next;
}

/** The installed program. `null`: there is none; the launcher's start says so. */
async function readInstalledProgram(): Promise<HarnessProgram | null> {
  try {
    return await readHarnessProgram(getDefaultClaudeCodePath());
  } catch {
    return null;
  }
}

/**
 * Takes over the refusal a session's record holds from an earlier wrapper. Once
 * Claude Code is new enough that no start sends the refused option, the record
 * drops it instead: the server reads it too, and has no version to ask.
 */
export async function adoptRecordedRefusal(client: {
  getMetadata(): Metadata | null;
  updateMetadata(handler: (metadata: Metadata) => Metadata): void;
}): Promise<void> {
  const refusal = client.getMetadata()?.windowRefusal;
  if (!refusal) return;
  if (assumesSmallWindow((await readInstalledProgram())?.version)) {
    adoptWindowRefusal(refusal);
    return;
  }
  client.updateMetadata(metadata => ({
    ...metadata,
    windowRefusal: undefined,
  }));
}

/** Plans a terminal start from the FINAL arguments of its launcher. */
export async function planTerminalLaunch(
  input: Omit<LaunchInput, "model"> & { args: string[] }
): Promise<TerminalLaunch> {
  const program = await readInstalledProgram();
  // The usage detector asks this memory about the running model.
  adoptWindowRefusal(
    assumesSmallWindow(program?.version) ? input.refused : null
  );
  const model = findModelArg(input.args)?.value;
  const { plan, windowInForce } = await decide({ ...input, model }, program);

  return {
    args: plan.model ? withModelArg(input.args, plan.model) : input.args,
    env: plannedEnv(input.childEnv, plan),
    suffixedModel: suffixedByUs(plan),
    compactsAtSetting: () => windowInForce || undefined,
  };
}

// ------------------------------------------------------------------------- sdk

/** What the running sdk child was started with, kept with its query. */
export interface RunningLaunch {
  /** The program it started from, not today's file (an update replaces that). */
  readonly program: HarnessProgram | null;
  /** The compaction window in its environment is ours. */
  readonly ownWindow: boolean;
  /** 1M context is switched off for it. */
  readonly oneMillionOff: boolean;
  /** The compaction windows the user set for it. */
  readonly userWindows: readonly number[];
  readonly configDir: string | undefined;
  /** The model it was asked to run, by its start or a live switch. */
  model: string | undefined;
  /** That model without its `[1m]`, when the suffix came from us. */
  suffixedModel: string | null;
}

export interface SdkLaunch {
  model: string | undefined;
  env: ChildEnv;
  running: RunningLaunch;
}

/** Plans the start of an sdk child: the program is `command`. */
export async function planSdkLaunch(
  input: LaunchInput & { command: string }
): Promise<SdkLaunch> {
  const program = await readHarnessProgram(input.command);
  const { plan, oneMillionOff, userWindows } = await decide(input, program);
  return {
    model: plan.model ?? input.model,
    env: plan.setWindow ? plannedEnv(input.childEnv, plan) : input.childEnv,
    running: {
      program,
      ownWindow: plan.setWindow,
      oneMillionOff,
      userWindows,
      configDir: input.childEnv?.CLAUDE_CONFIG_DIR,
      model: input.model,
      suffixedModel: suffixedByUs(plan),
    },
  };
}

const runningLaunches = new WeakMap<object, RunningLaunch>();

export function noteRunningLaunch(query: object, running: RunningLaunch): void {
  runningLaunches.set(query, running);
}

/**
 * Plans a live `set_model`. `null`: do not switch the running process, the next
 * message starts a new one. That is so when the process holds our window and the
 * new model goes bare to a Claude Code that gives 200,000 to an id it does not
 * know: the compaction storm of 2026-11-09. Nobody asks whether it knows this one.
 * `applied` notes the switch once Claude Code took it.
 */
export async function planLiveSwitch(
  query: object,
  input: { model: string; childEnv: ChildEnv; cwd: string }
): Promise<{ model: string; applied: () => void } | null> {
  const running = runningLaunches.get(query);
  const program = running?.program ?? null;
  const { plan } = await decide(
    {
      model: input.model,
      childEnv: running?.configDir
        ? { ...input.childEnv, CLAUDE_CONFIG_DIR: running.configDir }
        : input.childEnv,
      cwd: input.cwd,
      refused: processWindowRefusals.read(),
    },
    program
  );
  const model = plan.model ?? input.model;
  const pin = splitModelPin(model);
  if (
    running?.ownWindow &&
    pin?.id.startsWith("claude-") &&
    !pin.oneMillion &&
    assumesSmallWindow(program?.version)
  ) {
    logger.debug(
      `[model-window] no live switch to ${model}: the running process holds a window it could misapply; the next message starts a new process`
    );
    return null;
  }
  return {
    model,
    applied: () => {
      if (!running) return;
      running.model = input.model;
      running.suffixedModel = suffixedByUs(plan);
    },
  };
}

export interface WindowFlags {
  /** The window of the report is Claude Code's assumption. */
  contextWindowGuessed?: boolean;
  /** The session compacts at the "Compact at" setting. */
  compactsAtSetting?: boolean;
}

/**
 * The two flags that go with a usage reply of the running child (D-4), and
 * whether it gave our window variable no effect (`windowIgnored`: a bare 1M model
 * at 200,000). Call it with the model as the reply names it, suffix included. It
 * can ask the hub for the list, so nothing may wait for it.
 */
export async function reportedWindowFlags(
  running: RunningLaunch,
  usage: Pick<ContextUsagePayload, "model" | "maxTokens" | "autocompactSource">,
  refused: WindowRefusal | null
): Promise<WindowFlags & { windowIgnored?: boolean }> {
  if (
    assumesSmallWindow(running.program?.version) &&
    refusalCovers(refused, usage.model)
  ) {
    return { contextWindowGuessed: false };
  }
  const { maxTokens } = usage;
  const source = usage.autocompactSource;
  const pin = splitModelPin(usage.model);
  if (!source || !pin?.id.startsWith("claude-")) return {};
  if (source === "model-default") {
    return { contextWindowGuessed: false, compactsAtSetting: true };
  }
  // One in force is a fact, whatever the window is.
  const inForce: WindowFlags =
    source === "env" || source === "settings"
      ? { compactsAtSetting: true }
      : {};
  if (
    running.oneMillionOff ||
    pin.oneMillion ||
    isWindowByChoice(pin.id) ||
    // The files can name it for another model: then none is in force here, or a
    // larger one, under which Claude Code below 2.1.323 can assume 200,000.
    (inForce.compactsAtSetting &&
      maxTokens === ASSUMED_SMALL_WINDOW_TOKENS &&
      running.userWindows.includes(maxTokens) &&
      !(
        assumesSmallWindow(running.program?.version) &&
        running.userWindows.some(tokens => tokens > maxTokens)
      )) ||
    (maxTokens !== ASSUMED_SMALL_WINDOW_TOKENS &&
      maxTokens !== ONE_MILLION_TOKENS)
  ) {
    return { contextWindowGuessed: false, ...inForce };
  }
  const listed = listedWindow(await readCatalog(pin.id), pin.id);
  if (listed === maxTokens) return { contextWindowGuessed: false, ...inForce };
  // On no list only Claude Code's own warning says that it assumed the number.
  if (listed === undefined && !unrecognized.has(pin.id)) return inForce;
  return {
    contextWindowGuessed: true,
    compactsAtSetting: inForce.compactsAtSetting ?? false,
    ...(running.ownWindow &&
    maxTokens === ASSUMED_SMALL_WINDOW_TOKENS &&
    (listed ?? 0) >= ONE_MILLION_TOKENS
      ? { windowIgnored: true }
      : {}),
  };
}

/** The next start of this model goes without the variable. One log line. */
export function noteWindowIgnored(running: RunningLaunch): void {
  windowIgnored.add(programModelKey(running.program, running.model));
  logger.warn(
    `[model-window] Claude Code ${running.program?.version ?? "of an unread version"} gave ${running.model ?? "its own model"} 200,000 tokens although the window variable was set; the next start goes without it`
  );
}

/**
 * The `claudeRemote` callbacks of the sdk launcher that this issue wires. The
 * notice "does not recognize model ..." asks for an update of Claude Code; when
 * the live list has the model's window the session needs none, so only its log
 * row is written (D-8).
 */
export function sdkWindowCallbacks(
  session: {
    client: {
      sessionId: string;
      updateMetadata(handler: (metadata: Metadata) => Metadata): void;
    };
  },
  harness: Pick<HarnessSignalReporter, "queryCallbacks">
): ReturnType<HarnessSignalReporter["queryCallbacks"]> & {
  windowRefusals: WindowRefusals;
} {
  const callbacks = harness.queryCallbacks();
  const report = async (
    model: string,
    querySource: string | null
  ): Promise<void> => {
    const id = splitModelPin(model)?.id ?? model;
    unrecognized.add(id);
    const list = await readCatalog(id);
    if (
      !list ||
      list.source === "fallback" ||
      catalogWindow(list, model) === undefined
    ) {
      callbacks.onUnrecognizedModel(model, querySource);
      return;
    }
    if (markerLogged.has(model)) return;
    markerLogged.add(model);
    logger.reportError({
      message: formatUnrecognizedModelNotice(model),
      category: "unrecognized-model",
      severity: "warn",
      sessionId: session.client.sessionId,
      context: JSON.stringify({ model, querySource, launcher: "sdk" }),
    });
  };
  return {
    ...callbacks,
    windowRefusals: sessionWindowRefusals(session.client),
    onUnrecognizedModel: (model, querySource) =>
      void report(model, querySource),
  };
}
