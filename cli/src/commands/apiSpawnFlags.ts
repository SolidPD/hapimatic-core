// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Issue #6400: the one-pass flag scanner behind `hapi api sessions spawn`.
 *
 * The spawn command used to find each flag with its own `indexOf`, so one token
 * could be both a flag and another flag's value (`--name --yolo` turned YOLO
 * on), a value flag with no value was dropped (a trailing `--permission-mode`
 * sent no posture, so the node default applied), and a misspelled or `=`-form
 * flag was ignored. This scanner walks the tokens once, left to right, so each
 * token is a flag or the value of the flag before it, never both, and refuses
 * every malformed command instead of guessing. It mirrors the strict walk in
 * `resolveWaitUntilRequest` (`api.ts`). The board-26 PM ruled each refusal
 * class on 2026-11-11 (D1-D4, option 1).
 *
 * The server stays the authoritative posture check; this only makes what the
 * CLI sends match what the caller typed.
 */
import { nativeSelectionProblem, type McpSet } from "@hapi/protocol";
import { CODEX_REASONING_EFFORTS } from "@hapi/protocol/codexModelCatalog";
import { EFFORT_LEVELS, type EffortLevel } from "@hapi/protocol/effort";
import {
  MODEL_MODES,
  PERMISSION_MODES,
  resolveModelSelectionForFlavor,
  type ModelMode,
} from "@hapi/protocol/modes";
import {
  SESSION_ROLES,
  type NativeModelSelection,
} from "@hapi/protocol/schemas";

/** Issue #7281: the agents `--agent` takes (the spawn route's `agent` enum). */
export const SPAWN_AGENTS = ["claude", "codex", "gemini", "opencode"] as const;

/** The usage text `hapi api sessions spawn` prints (moved from `api.ts`). */
export const SPAWN_USAGE =
  "Usage: hapi api sessions spawn --dir <path> [--machine <id>] [--name <display-name>] [--agent <agent>] [--session-role <role>] [--model-mode <mode>] [--effort <level>] [--model <gateway-model>] [--native-model <id>] [--reasoning-effort <level>] [--yolo | --permission-mode <mode>] [--mcp <name>]... [--mcp-none | --mcp-all] [--mcp-enable-for-project] [--parent-session-id <id>] [--operator-facing]";

/** Flags that take exactly one value. */
export const SPAWN_VALUE_FLAGS = [
  "--dir",
  "--machine",
  "--name",
  "--agent",
  "--session-role",
  "--model-mode",
  "--effort",
  "--model",
  "--native-model",
  "--reasoning-effort",
  "--permission-mode",
  "--parent-session-id",
] as const;

/** Flags that take a value and may repeat; every value is kept, in order. */
export const SPAWN_REPEATED_FLAGS = ["--mcp"] as const;

/** Flags that take no value. */
export const SPAWN_BOOLEAN_FLAGS = [
  "--yolo",
  "--mcp-none",
  "--mcp-all",
  "--mcp-enable-for-project",
  "--operator-facing",
] as const;

/** The scanned spawn flags. */
export type SpawnFlagScan = {
  values: ReadonlyMap<string, string>;
  repeated: ReadonlyMap<string, readonly string[]>;
  booleans: ReadonlySet<string>;
};

const VALUE_FLAGS: ReadonlySet<string> = new Set(SPAWN_VALUE_FLAGS);
const REPEATED_FLAGS: ReadonlySet<string> = new Set(SPAWN_REPEATED_FLAGS);
const BOOLEAN_FLAGS: ReadonlySet<string> = new Set(SPAWN_BOOLEAN_FLAGS);

/** The valid values to name when an enum flag is given no value. */
function validValuesHint(flag: string): string {
  switch (flag) {
    case "--permission-mode":
      return ` Valid modes: ${PERMISSION_MODES.join(", ")}.`;
    case "--session-role":
      return ` Valid roles: ${SESSION_ROLES.join(", ")}.`;
    case "--model-mode":
      return ` Valid modes: ${MODEL_MODES.join(", ")}.`;
    case "--effort":
      return ` Valid levels: ${EFFORT_LEVELS.join(", ")}.`;
    case "--agent":
      return ` Valid agents: ${SPAWN_AGENTS.join(", ")}.`;
    case "--reasoning-effort":
      return ` Valid levels (Codex): ${CODEX_REASONING_EFFORTS.join(", ")}.`;
    default:
      return "";
  }
}

/**
 * Scan the spawn flags (the tokens after the `spawn` verb). Returns the scan,
 * or `{ error }` for the first malformed token:
 *   - `--help` / `-h`: the usage text;
 *   - a value flag with no value, or with a value starting with `--`;
 *   - a single-value flag given twice (D3);
 *   - an empty `--machine` (D4), which would otherwise spawn on the local node;
 *   - a known flag in the `--flag=value` form (D1), naming the space form;
 *   - an unknown option or a stray token (D2), with the usage text.
 * A value may start with a single dash (`--name -draft`) or be empty
 * (`--name ""`), as before.
 */
export function scanSpawnFlags(
  tokens: readonly string[]
): SpawnFlagScan | { error: string } {
  const values = new Map<string, string>();
  const repeated = new Map<string, string[]>();
  const booleans = new Set<string>();

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;

    if (token === "--help" || token === "-h") {
      return { error: SPAWN_USAGE };
    }

    if (VALUE_FLAGS.has(token) || REPEATED_FLAGS.has(token)) {
      const value = tokens[i + 1];
      if (value === undefined || value.startsWith("--")) {
        return {
          error: `${token} needs a value.${validValuesHint(token)}`,
        };
      }
      if (REPEATED_FLAGS.has(token)) {
        repeated.set(token, [...(repeated.get(token) ?? []), value]);
      } else {
        if (values.has(token)) {
          return { error: `${token} was given more than once.` };
        }
        if (token === "--machine" && value === "") {
          return { error: "--machine needs a machine id, not an empty value." };
        }
        values.set(token, value);
      }
      i++;
      continue;
    }

    if (BOOLEAN_FLAGS.has(token)) {
      booleans.add(token);
      continue;
    }

    const eq = token.startsWith("--") ? token.indexOf("=") : -1;
    if (eq > 0) {
      const flag = token.slice(0, eq);
      if (VALUE_FLAGS.has(flag) || REPEATED_FLAGS.has(flag)) {
        return { error: `Use "${flag} <value>", not "${token}".` };
      }
      if (BOOLEAN_FLAGS.has(flag)) {
        return {
          error: `"${flag}" takes no value: pass "${flag}" alone, not "${token}".`,
        };
      }
    }

    return token.startsWith("-")
      ? { error: `Unknown option "${token}". ${SPAWN_USAGE}` }
      : { error: `Unexpected argument "${token}". ${SPAWN_USAGE}` };
  }

  return { values, repeated, booleans };
}

/**
 * Parsed result of `hapi api sessions spawn` flags. `--dir` is required;
 * `machineId` defaults to the local machine when `--machine` is omitted
 * (issue #994); `name` is the optional session display name.
 */
export type ResolvedSpawnArgs = {
  dir: string;
  machineId: string;
  name?: string;
  /** Issue #2155: role-scoped `@`-include profile (pm/worker/researcher/closer/
   *  interactive). Validated strictly here (clear CLI error on a typo); absent
   *  → the spawned session loads the FULL stack. */
  sessionRole?: string;
  /** Issue #2434: Claude model-mode pin (default/sonnet/opus/fable). Validated
   *  strictly here (clear CLI error on a typo); absent → the session follows
   *  the normal default-mode resolution, byte-identical to pre-#2434. */
  modelMode?: string;
  /** Issue #6166: Claude reasoning-effort pin (low/medium/high/xhigh/max).
   *  Validated strictly here; absent → the target node's default (xhigh unless
   *  the node sets HAPI_DEFAULT_EFFORT or settings.json defaultEffort), and the
   *  request body is byte-identical to before. */
  effort?: EffortLevel;
  /** Issue #2479: link the spawned session to a parent (managed peer). Defaults
   *  to the caller's HAPI_SESSION_ID when the flag is omitted, so a spawn from
   *  inside a session auto-links to it. May be a tag; the server resolves it. */
  parentSessionId?: string;
  /** Issue #6218: `--yolo` asks for a peer that bypasses permission prompts.
   *  Absent → the node's default spawn permission mode (not YOLO unless the
   *  operator set it). */
  yolo?: true;
  /** Issue #6218: `--permission-mode <mode>` — the peer's starting permission
   *  mode, validated strictly here; the server checks it against the harness. */
  permissionMode?: string;
  /** Issue #6171: the MCP servers the session starts with (see
   *  {@link mcpSetFromScan}). Absent → the project's default, else every
   *  server, and the request body is byte-identical to before. */
  mcpSet?: McpSet;
  /** Issue #7225 (R8): mark the session operator-facing (`--operator-facing`). */
  operatorFacing?: true;
  /** Issue #7281 (ruling D5): the spawn's agent (`--agent`). Absent → Claude,
   *  and the request body carries no `agent`, as before. */
  agent?: (typeof SPAWN_AGENTS)[number];
  /** Issue #7281: the OpenRouter gateway model of a Codex or OpenCode session
   *  (`--model`, the wire's `model`). */
  model?: string;
  /** Issue #7281: the native model and Codex reasoning effort
   *  (`--native-model`, `--reasoning-effort`), sent as the wire's
   *  `nativeModelSelection`, the field the web New Session form sends. */
  nativeModelSelection?: NativeModelSelection;
};
export type SpawnArgsError = { error: string };

/** Issue #7281: the CLI flag behind each field the shared guard names. */
const GUARD_FIELD_FLAGS: Record<string, string> = {
  modelMode: "--model-mode",
  nativeModelSelection: "--native-model / --reasoning-effort",
  "nativeModelSelection.modelId": "--native-model",
  "nativeModelSelection.reasoningEffort": "--reasoning-effort",
};

/** Issue #7281: the agent and model flags of a spawn, or the first refusal. */
export function resolveSpawnModelFlags(
  scan: SpawnFlagScan,
  ctx: { effort?: EffortLevel; modelMode?: ModelMode }
):
  | {
      agent?: (typeof SPAWN_AGENTS)[number];
      model?: string;
      nativeModelSelection?: NativeModelSelection;
    }
  | { error: string } {
  // Issue #7281 (ruling D5): the agent and its model flags mirror the wire's
  // `agent`, `model` and `nativeModelSelection`; no --model-routing (ruling
  // N3). Each is checked here, then the shared guard the spawn routes call
  // (`nativeSelectionProblem`) judges the set, so the CLI refuses what the
  // route would refuse, naming the flag.
  const agentRaw = scan.values.get("--agent");
  const agent = SPAWN_AGENTS.find(a => a === agentRaw);
  if (agentRaw !== undefined && agent === undefined) {
    return {
      error: `Invalid --agent '${agentRaw}'. Valid agents: ${SPAWN_AGENTS.join(", ")}.`,
    };
  }
  const reasoningEffort = scan.values.get("--reasoning-effort");
  if (
    reasoningEffort !== undefined &&
    !(CODEX_REASONING_EFFORTS as readonly string[]).includes(reasoningEffort)
  ) {
    return {
      error: `Invalid --reasoning-effort '${reasoningEffort}'. Valid levels: ${CODEX_REASONING_EFFORTS.join(", ")} (Codex sessions only).`,
    };
  }
  if (ctx.effort !== undefined && agent !== undefined && agent !== "claude") {
    return {
      error:
        agent === "codex"
          ? "--effort is for a Claude session only: for a Codex session pass --reasoning-effort."
          : `--effort is for a Claude session only: the ${agent} agent has no reasoning-effort setting.`,
    };
  }
  const model = scan.values.get("--model");
  const nativeModel = scan.values.get("--native-model");
  for (const [flag, value] of [
    ["--model", model],
    ["--native-model", nativeModel],
  ] as const) {
    if (value !== undefined && value.trim() === "") {
      return { error: `${flag} needs a model id, not an empty value.` };
    }
  }
  // The gateway model is read only for a flavor with an OpenRouter source
  // (codex, opencode); for any other it would be accepted and ignored.
  if (
    model !== undefined &&
    !resolveModelSelectionForFlavor(agent ?? "claude").hasOpenRouterSource
  ) {
    return {
      error: `--model is the OpenRouter gateway model of a Codex or OpenCode session, not a ${agent ?? "claude"} session: for Claude use --model-mode, for Gemini --native-model.`,
    };
  }
  const nativeModelSelection: NativeModelSelection | undefined =
    nativeModel !== undefined || reasoningEffort !== undefined
      ? {
          ...(nativeModel !== undefined ? { modelId: nativeModel } : {}),
          ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
        }
      : undefined;
  const modelProblem = nativeSelectionProblem({
    agent,
    model,
    nativeModelSelection,
    modelMode: ctx.modelMode,
  });
  if (modelProblem) {
    const flag = GUARD_FIELD_FLAGS[modelProblem.field] ?? modelProblem.field;
    return { error: `Invalid ${flag}: ${modelProblem.error}.` };
  }

  return { agent, model, nativeModelSelection };
}
