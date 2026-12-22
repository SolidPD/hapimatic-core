// SPDX-License-Identifier: AGPL-3.0-only
import { isAbsolute } from "node:path";
import {
  HARNESS_MODEL_PROBE_CANARY_ID,
  HARNESS_MODEL_PROBE_POSITIVE_CONTROL_ID,
  normalizeGatedClaudeModelId,
  type ClaudeModelsResponse,
  type HarnessModelRefusalCode,
  type HarnessModelRefusalDetail,
  type HarnessModelSupportResponse,
  type HarnessModelVerdict,
  type HarnessModelVerdictReason,
} from "@hapi/protocol";
import type { ErrorLogger } from "../logging/errorLogger";
import type { BinaryIdentity } from "./binaryIdentity";
import { INSTALLED_MAX_AGE_MS, READ_WAIT_MS } from "./freshnessBounds";
import type { GateConfig } from "./modelGateConfig";
import {
  killLiveProbes,
  type ModelProbeFn,
  type ProbeResult,
  type VersionReadFn,
} from "./modelSupportProbe";

/**
 * The harness model-support service (issue #6546, epic #6545): which explicit
 * model ids the Claude Code installed on THIS node recognizes.
 *
 * It asks the binary itself (`modelSupportProbe.ts`), caches each verdict under
 * the binary's identity (#6549's `readBinaryIdentity`), and answers three
 * readers: the model-support route (`snapshot`, `refresh`), a start or switch
 * check (`check`), and #6550's cache-only read (`peekVerdict`). Nothing calls
 * `check` yet: issue #6546's second pull request adds the two refusals.
 *
 * Design rule: "supported" needs evidence. A probe that failed, a binary that
 * changed under its probe, and a control that did not behave all end as
 * `unverified`, and no failure here is thrown into a start or a switch.
 *
 * Design, measurements and limits:
 * `docs/internal/architecture/harness-model-support.md`.
 */

const CATEGORY = "harness-model-support";
const UNVERIFIED_RETRY_MS = 30_000;
/** One decision, probes and version read included: two probe timeouts. */
const DECISION_DEADLINE_MS = 30_000;
const DECISION_PROBE_CONCURRENCY = 2;
const BACKGROUND_PROBE_CONCURRENCY = 1;
const MAX_IDENTITIES = 4;
const MAX_VERDICTS_PER_IDENTITY = 256;
/** How often a decision starts over because the binary changed under it. */
const MAX_BINARY_CHANGES = 3;

export interface CheckContext {
  /** `spawn`: the binary that start runs. `node`: every binary this node uses. */
  scope: "spawn" | "node";
  /** The path a start from another federation node carries. */
  claudePath?: string;
  machineId?: string;
}

export interface HarnessModelRefusal {
  code: HarnessModelRefusalCode;
  message: string;
  detail: HarnessModelRefusalDetail;
}

/** What `SyncEngine` holds. */
export interface HarnessModelGate {
  /**
   * Null: go ahead. Otherwise the refusal. May start probes and take up to
   * {@link DECISION_DEADLINE_MS}; never throws. Null while the gate is off.
   */
  check(
    rawModel: string | null | undefined,
    ctx: CheckContext
  ): Promise<HarnessModelRefusal | null>;
  /**
   * The cached verdict, or null for "unknown" (never for "supported"). Starts
   * no probe, works with the gate off, never throws. What a caller must not
   * assume is listed in the design page.
   */
  peekVerdict(
    rawModel: string | null | undefined,
    ctx: CheckContext
  ): HarnessModelVerdict | null;
}

/** Every one is required: a missing one must not mean "use the real binary". */
export interface HarnessModelSupportDeps {
  /** The launcher's own lookup, `resolveAgentBinary("claude")`. */
  resolveDefaultBinary: () => string | null;
  /** The node's federation `claudePath`, the second candidate. */
  configuredClaudePath: string | null;
  readIdentity: (foundPath: string) => BinaryIdentity | null;
  /** True only when the machine's record names another host. */
  isRemoteMachine: (machineId: string) => boolean;
  probeRoot: string;
  probe: ModelProbeFn;
  readVersion: VersionReadFn;
  getCatalog: () => ClaudeModelsResponse;
  readGateConfig: () => Promise<GateConfig>;
  errorLogger: Pick<ErrorLogger, "error" | "warn" | "info"> | null;
  now: () => number;
}

/** `refresh()` while the gate is off. */
export class GateOffError extends Error {
  constructor() {
    super("The harness model gate is off, so no probe runs.");
    this.name = "GateOffError";
  }
}

type Lane = "decision" | "background";
type Mechanism = HarnessModelSupportResponse["mechanism"];
/** The version belongs to the binary, so it is added when a verdict is read. */
type StoredVerdict = Omit<HarnessModelVerdict, "installedVersion">;

interface Controls {
  mechanism: Mechanism;
  /** Why the mechanism is `unavailable`. */
  failure: HarnessModelVerdictReason;
  at: number;
}

/** Everything known about one binary; it goes when its identity changes. */
interface BinaryState {
  identity: BinaryIdentity;
  version: string | null;
  versionReadAt: number | null;
  versionRun: Promise<void> | null;
  controls: Controls | null;
  controlsRun: Promise<Controls | null> | null;
  logged: Set<string>;
  verdicts: Map<string, StoredVerdict>;
  inflight: Map<string, Promise<HarnessModelVerdict | null>>;
}

const REASON_TEXT: Record<HarnessModelVerdictReason, string> = {
  not_recognized: "it is not recognized",
  window_mismatch: "its context window differs from the published one",
  recognition_unavailable: "this Claude Code version cannot be checked",
  harness_not_found: "no Claude Code was found",
  probe_failed: "the check failed",
  probe_timeout: "the check timed out",
  option_rejected: "this Claude Code does not accept the check's options",
  gate_off: "the check is switched off",
};

const SEVERITY = { supported: 0, unverified: 1, unsupported: 2 } as const;

function worst(verdicts: HarnessModelVerdict[]): HarnessModelVerdict | null {
  let result: HarnessModelVerdict | null = null;
  for (const v of verdicts) {
    if (!result || SEVERITY[v.verdict] > SEVERITY[result.verdict]) result = v;
  }
  return result;
}

/** At most `max` runs at once; the others wait their turn. */
function createLimiter(max: number): <T>(run: () => Promise<T>) => Promise<T> {
  let active = 0;
  const waiting: Array<() => void> = [];
  return async run => {
    if (active >= max) await new Promise<void>(next => waiting.push(next));
    else active++;
    try {
      return await run();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else active--;
    }
  };
}

/** `work`, or `late()` when it takes longer than `ms`; `work` goes on. */
async function within<T>(
  work: Promise<T>,
  ms: number,
  late: () => T
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<T>(resolve => {
        timer = setTimeout(() => resolve(late()), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export class HarnessModelSupportService implements HarnessModelGate {
  /** By identity key, least recently used first. */
  private readonly states = new Map<string, BinaryState>();
  private readonly lanes: Record<Lane, ReturnType<typeof createLimiter>> = {
    decision: createLimiter(DECISION_PROBE_CONCURRENCY),
    background: createLimiter(BACKGROUND_PROBE_CONCURRENCY),
  };
  private readonly decisionDeadlineMs: number;
  private readonly readWaitMs: number;
  private readonly remoteLogged = new Set<string>();
  private lastGate: GateConfig = {
    enabled: true,
    refuseUnverified: true,
    source: "default",
    rejected: [],
  };
  private sweepRun: Promise<void> | null = null;
  /** Bumped by `refresh` and `stop`, which end a running sweep. */
  private generation = 0;
  private stopped = false;

  constructor(
    private readonly deps: HarnessModelSupportDeps,
    /** Test seam. */
    limits: { decisionDeadlineMs?: number; readWaitMs?: number } = {}
  ) {
    this.decisionDeadlineMs = limits.decisionDeadlineMs ?? DECISION_DEADLINE_MS;
    this.readWaitMs = limits.readWaitMs ?? READ_WAIT_MS;
  }

  // ─── Readers ───────────────────────────────────────────────

  async check(
    rawModel: string | null | undefined,
    ctx: CheckContext
  ): Promise<HarnessModelRefusal | null> {
    const model = normalizeGatedClaudeModelId(rawModel);
    if (!model) return null;
    const gate = await this.readGate();
    if (!gate.enabled) return null;
    try {
      if (this.isRemote(ctx)) {
        this.logRemoteOnce(ctx.machineId!);
        return null;
      }
      const verdict = await within(
        this.decide(model, ctx),
        this.decisionDeadlineMs,
        () => this.unverified(model, "probe_timeout")
      );
      return this.refusalFor(gate, verdict);
    } catch (error) {
      this.log("error", `the check of "${model}" failed: ${describe(error)}`);
      return this.refusalFor(gate, this.unverified(model, "probe_failed"));
    }
  }

  peekVerdict(
    rawModel: string | null | undefined,
    ctx: CheckContext
  ): HarnessModelVerdict | null {
    try {
      const model = normalizeGatedClaudeModelId(rawModel);
      if (!model || this.isRemote(ctx)) return null;
      return worst(this.cached(this.targets(ctx), model));
    } catch {
      return null;
    }
  }

  /**
   * This node's verdict for every catalog model. With the gate on it first
   * probes what is missing or stale, for at most {@link READ_WAIT_MS}: an id
   * whose probe is still going then reads `unverified / probe_timeout` in this
   * answer only, and the next read has its verdict.
   */
  async snapshot(): Promise<HarnessModelSupportResponse> {
    const gate = await this.readGate();
    if (gate.enabled && !this.stopped) {
      await within(this.sweep(), this.readWaitMs, () => undefined);
    }
    return this.build(this.lastGate);
  }

  /** The same answer from the cache alone. Starts nothing. */
  cachedSnapshot(): HarnessModelSupportResponse {
    return this.build(this.lastGate);
  }

  /** Forget every verdict and probe again. Throws {@link GateOffError}. */
  async refresh(): Promise<HarnessModelSupportResponse> {
    if (!(await this.readGate()).enabled) throw new GateOffError();
    this.generation++;
    this.sweepRun = null;
    this.states.clear();
    return this.snapshot();
  }

  /** Fill the cache at boot, so the first start does not wait for a probe. */
  async warm(): Promise<void> {
    try {
      if ((await this.readGate()).enabled) await this.snapshot();
    } catch (error) {
      this.log("warn", `the boot check failed: ${describe(error)}`);
    }
  }

  stop(): void {
    this.stopped = true;
    this.generation++;
    killLiveProbes();
  }

  // ─── Which binary ──────────────────────────────────────────

  /** The binaries `ctx` is about. A path that cannot be read is no candidate. */
  private targets(ctx: CheckContext): BinaryIdentity[] {
    if (ctx.scope === "spawn" && ctx.claudePath && isAbsolute(ctx.claudePath)) {
      const own = this.deps.readIdentity(ctx.claudePath);
      if (own) return [own];
    }
    const paths =
      ctx.scope === "spawn"
        ? [this.deps.resolveDefaultBinary()]
        : [this.deps.resolveDefaultBinary(), this.deps.configuredClaudePath];
    const found = new Map<string, BinaryIdentity>();
    for (const path of paths) {
      const identity = path ? this.deps.readIdentity(path) : null;
      if (identity && !found.has(identity.realPath)) {
        found.set(identity.realPath, identity);
      }
    }
    return [...found.values()];
  }

  /** The server can judge only a binary on its own host. */
  private isRemote(ctx: CheckContext): boolean {
    return !!ctx.machineId && this.deps.isRemoteMachine(ctx.machineId);
  }

  private logRemoteOnce(machineId: string): void {
    if (this.remoteLogged.has(machineId)) return;
    this.remoteLogged.add(machineId);
    this.log(
      "info",
      `machine ${machineId} runs on another host: its models are not checked here`
    );
  }

  // ─── Verdicts ──────────────────────────────────────────────

  private async decide(
    model: string,
    ctx: CheckContext
  ): Promise<HarnessModelVerdict> {
    const verdicts = await Promise.all(
      this.targets(ctx).map(t =>
        this.verdictFor(t.foundPath, model, "decision")
      )
    );
    return worst(verdicts) ?? this.unverified(model, "harness_not_found");
  }

  private async verdictFor(
    foundPath: string,
    model: string,
    lane: Lane
  ): Promise<HarnessModelVerdict> {
    for (let i = 0; i < MAX_BINARY_CHANGES; i++) {
      const identity = this.deps.readIdentity(foundPath);
      if (!identity) return this.unverified(model, "harness_not_found");
      const state = await this.freshState(identity);
      const verdict = await this.judge(state, model, lane);
      if (verdict) return verdict;
      // The binary was replaced while it was asked: ask the new one.
    }
    return this.unverified(model, "probe_failed");
  }

  /** The state of this binary, its version read within the freshness bound. */
  private async freshState(identity: BinaryIdentity): Promise<BinaryState> {
    const state = this.states.get(identity.key) ?? this.newState(identity);
    this.states.delete(identity.key);
    this.states.set(identity.key, state);
    // The same file may now be reached by another path: ask about that one.
    state.identity = identity;
    const limit =
      state.version === null ? UNVERIFIED_RETRY_MS : INSTALLED_MAX_AGE_MS;
    if (
      state.versionReadAt === null ||
      this.deps.now() - state.versionReadAt >= limit
    ) {
      state.versionRun ??= this.readVersion(state).finally(() => {
        state.versionRun = null;
      });
      await state.versionRun;
    }
    return this.states.get(identity.key) ?? state;
  }

  private newState(identity: BinaryIdentity): BinaryState {
    // An update replaced what these states described.
    for (const [key, old] of this.states) {
      if (
        old.identity.realPath === identity.realPath ||
        old.identity.foundPath === identity.foundPath
      ) {
        this.states.delete(key);
      }
    }
    const state: BinaryState = {
      identity,
      version: null,
      versionReadAt: null,
      versionRun: null,
      controls: null,
      controlsRun: null,
      logged: new Set(),
      verdicts: new Map(),
      inflight: new Map(),
    };
    this.states.set(identity.key, state);
    while (this.states.size > MAX_IDENTITIES) {
      this.states.delete(this.states.keys().next().value!);
    }
    return state;
  }

  private async readVersion(state: BinaryState): Promise<void> {
    const before = state.version;
    const version = await this.deps
      .readVersion({
        binary: state.identity.realPath,
        probeRoot: this.deps.probeRoot,
      })
      .catch(() => null);
    const at = this.deps.now();
    if (version === null && before !== null) {
      // A failed read says nothing new: keep what is known, renew nothing, and
      // read again after the retry interval.
      state.versionReadAt = at - INSTALLED_MAX_AGE_MS + UNVERIFIED_RETRY_MS;
      return;
    }
    if (version !== before && state.controls) {
      // Another Claude Code behind an unchanged file (a wrapper, a version
      // manager's shim): nothing learned about the old one holds.
      if (this.states.get(state.identity.key) !== state) return;
      const next = this.newState(state.identity);
      next.version = version;
      next.versionReadAt = at;
      return;
    }
    state.version = version;
    state.versionReadAt = at;
    if (version === null) return;
    for (const [model, v] of state.verdicts) {
      if (v.verdict !== "unverified") {
        state.verdicts.set(model, { ...v, checkedAt: at });
      }
    }
  }

  /** Null: the binary changed under the probe, so its answer was dropped. */
  private judge(
    state: BinaryState,
    model: string,
    lane: Lane
  ): Promise<HarnessModelVerdict | null> {
    const cached = state.verdicts.get(model);
    if (cached) {
      const limit =
        cached.verdict === "unverified"
          ? UNVERIFIED_RETRY_MS
          : INSTALLED_MAX_AGE_MS;
      if (this.deps.now() - cached.checkedAt < limit) {
        return Promise.resolve(this.view(state, cached));
      }
    }
    let run = state.inflight.get(model);
    if (!run) {
      run = this.probeModel(state, model, lane).finally(() => {
        state.inflight.delete(model);
      });
      state.inflight.set(model, run);
    }
    return run;
  }

  private async probeModel(
    state: BinaryState,
    model: string,
    lane: Lane
  ): Promise<HarnessModelVerdict | null> {
    const controls = await this.controlsFor(state, lane);
    if (!controls) return null;
    let verdict: StoredVerdict;
    if (controls.mechanism === "unavailable") {
      verdict = this.undecided(model, controls.failure);
    } else {
      const result = await this.ask(state, model, lane);
      if (!result) return null;
      if (!result.ok) {
        this.logOnce(
          state,
          `probe ${result.failure}`,
          "warn",
          `asking Claude Code ${state.version ?? "(version unknown)"} about "${model}" failed (${result.failure}${result.detail ? `: ${result.detail}` : ""})`
        );
      }
      verdict = this.conclude(controls.mechanism, model, result);
    }
    this.store(state, verdict);
    return this.view(state, verdict);
  }

  private conclude(
    mechanism: "recognition" | "window-parity",
    model: string,
    result: ProbeResult
  ): StoredVerdict {
    if (!result.ok) return this.undecided(model, result.failure);
    const supported: StoredVerdict = {
      model,
      verdict: "supported",
      ...(result.rawMaxTokens !== null && {
        contextWindow: result.rawMaxTokens,
      }),
      checkedAt: this.deps.now(),
    };
    if (mechanism === "recognition") {
      if (!result.flagged) return supported;
      return {
        model,
        verdict: "unsupported",
        reason: "not_recognized",
        checkedAt: this.deps.now(),
      };
    }
    const { models, source } = this.deps.getCatalog();
    const published =
      source === "fallback"
        ? undefined
        : models.find(m => m.id === model)?.maxInputTokens;
    if (published === undefined) {
      return this.undecided(model, "recognition_unavailable");
    }
    return result.rawMaxTokens === published
      ? supported
      : this.undecided(model, "window_mismatch");
  }

  /** The two controls, run once per binary and again only while they fail. */
  private controlsFor(
    state: BinaryState,
    lane: Lane
  ): Promise<Controls | null> {
    const known = state.controls;
    if (
      known &&
      (known.mechanism !== "unavailable" ||
        this.deps.now() - known.at < UNVERIFIED_RETRY_MS)
    ) {
      return Promise.resolve(known);
    }
    state.controlsRun ??= this.runControls(state, lane).finally(() => {
      state.controlsRun = null;
    });
    return state.controlsRun;
  }

  private async runControls(
    state: BinaryState,
    lane: Lane
  ): Promise<Controls | null> {
    const [canary, family] = await Promise.all([
      this.ask(state, HARNESS_MODEL_PROBE_CANARY_ID, lane),
      this.ask(state, HARNESS_MODEL_PROBE_POSITIVE_CONTROL_ID, lane),
    ]);
    if (!canary || !family) return null;
    const controls: Controls = {
      mechanism: "recognition",
      failure: "recognition_unavailable",
      at: this.deps.now(),
    };
    const claude = `Claude Code ${state.version ?? "(version unknown)"} at ${state.identity.realPath}`;
    const relief =
      'To switch the model check off on this node, set "harnessModelGate": { "enabled": false } in settings.json.';
    const blocked = !canary.ok ? canary : !family.ok ? family : null;
    if (blocked) {
      controls.mechanism = "unavailable";
      controls.failure = blocked.failure;
      this.logOnce(
        state,
        "blocked",
        "warn",
        `${claude} cannot be asked about models (${blocked.failure}${blocked.detail ? `: ${blocked.detail}` : ""}), so every explicit model reads as unverified.${blocked.failure === "option_rejected" ? " Update Claude Code on this node." : ""} ${relief}`
      );
    } else if (family.ok && family.flagged) {
      controls.mechanism = "unavailable";
      this.logOnce(
        state,
        "family",
        "error",
        `${claude} reports the family name "${HARNESS_MODEL_PROBE_POSITIVE_CONTROL_ID}" as unknown, so its warnings cannot be trusted and every explicit model reads as unverified. ${relief}`
      );
    } else if (canary.ok && !canary.flagged) {
      controls.mechanism = "window-parity";
      this.logOnce(
        state,
        "canary",
        "error",
        `${claude} no longer warns about a made-up model, so models are checked by comparing context windows with the published ones. ${relief}`
      );
    }
    state.controls = controls;
    return controls;
  }

  /**
   * One probe. Null when the answer would not be about this state's binary: the
   * file changed, or `refresh` or an update replaced the state meanwhile.
   */
  private async ask(
    state: BinaryState,
    model: string,
    lane: Lane
  ): Promise<ProbeResult | null> {
    const result = await this.lanes[lane](
      async (): Promise<ProbeResult | null> =>
        this.states.get(state.identity.key) !== state
          ? null
          : this.stopped
            ? { ok: false, failure: "probe_failed", detail: "stopped" }
            : this.deps
                .probe({
                  binary: state.identity.realPath,
                  model,
                  probeRoot: this.deps.probeRoot,
                })
                .catch(
                  (error: unknown): ProbeResult => ({
                    ok: false,
                    failure: "probe_failed",
                    detail: describe(error),
                  })
                )
    );
    const now = this.deps.readIdentity(state.identity.foundPath);
    return now?.key === state.identity.key ? result : null;
  }

  private store(state: BinaryState, verdict: StoredVerdict): void {
    state.verdicts.delete(verdict.model);
    state.verdicts.set(verdict.model, verdict);
    if (state.verdicts.size <= MAX_VERDICTS_PER_IDENTITY) return;
    const listed = new Set(
      this.deps.getCatalog().models.map(m => normalizeGatedClaudeModelId(m.id))
    );
    for (const model of state.verdicts.keys()) {
      if (listed.has(model) || model === verdict.model) continue;
      state.verdicts.delete(model);
      return;
    }
  }

  // ─── The list ──────────────────────────────────────────────

  /** One background pass over the catalog, shared by concurrent readers. */
  private sweep(): Promise<void> {
    if (this.sweepRun) return this.sweepRun;
    const run = this.runSweep(this.generation).finally(() => {
      if (this.sweepRun === run) this.sweepRun = null;
    });
    this.sweepRun = run;
    return run;
  }

  private async runSweep(generation: number): Promise<void> {
    try {
      for (const target of this.targets({ scope: "node" })) {
        for (const { id } of this.deps.getCatalog().models) {
          const model = normalizeGatedClaudeModelId(id);
          if (!model) continue;
          if (!(await this.readGate()).enabled) return;
          if (generation !== this.generation) return;
          await this.verdictFor(target.foundPath, model, "background");
        }
      }
    } catch (error) {
      this.log("error", `the catalog check failed: ${describe(error)}`);
    }
  }

  private build(gate: GateConfig): HarnessModelSupportResponse {
    const targets = this.targets({ scope: "node" });
    // The version and mechanism are those of the binary a local start runs.
    const launch = this.targets({ scope: "spawn" })[0];
    const known: HarnessModelVerdict[] = [];
    const models = this.deps.getCatalog().models.map(({ id }) => {
      const model = normalizeGatedClaudeModelId(id);
      if (!model) return this.unverified(id, "recognition_unavailable");
      const cached = this.cached(targets, model);
      known.push(...cached);
      if (!gate.enabled) {
        return worst(cached) ?? this.unverified(model, "gate_off");
      }
      if (targets.length === 0) {
        return this.unverified(model, "harness_not_found");
      }
      // A candidate with no verdict yet counts as unverified here.
      const missing = cached.length < targets.length;
      return worst([
        ...cached,
        ...(missing ? [this.unverified(model, "probe_timeout")] : []),
      ])!;
    });
    const main = launch ? this.states.get(launch.key) : undefined;
    return {
      harnessId: "claude-code",
      installedVersion: main?.version ?? null,
      gate: { enabled: gate.enabled, source: gate.source },
      mechanism: main?.controls?.mechanism ?? "unavailable",
      checkedAt: known.length ? Math.max(...known.map(v => v.checkedAt)) : null,
      models,
    };
  }

  private cached(
    targets: BinaryIdentity[],
    model: string
  ): HarnessModelVerdict[] {
    return targets.flatMap(target => {
      const state = this.states.get(target.key);
      const verdict = state?.verdicts.get(model);
      return state && verdict ? [this.view(state, verdict)] : [];
    });
  }

  // ─── Small helpers ─────────────────────────────────────────

  private view(state: BinaryState, v: StoredVerdict): HarnessModelVerdict {
    return { ...v, installedVersion: state.version };
  }

  private undecided(
    model: string,
    reason: HarnessModelVerdictReason
  ): StoredVerdict {
    return {
      model,
      verdict: "unverified",
      reason,
      checkedAt: this.deps.now(),
    };
  }

  /** An unverified verdict that is not cached. */
  private unverified(
    model: string,
    reason: HarnessModelVerdictReason
  ): HarnessModelVerdict {
    return { ...this.undecided(model, reason), installedVersion: null };
  }

  private refusalFor(
    gate: GateConfig,
    v: HarnessModelVerdict
  ): HarnessModelRefusal | null {
    if (v.verdict === "supported") return null;
    const reason = v.reason ?? "probe_failed";
    const unsupported = v.verdict === "unsupported";
    const claude = `Claude Code ${v.installedVersion ?? "(version unknown)"}`;
    const message = unsupported
      ? `${claude} on this node does not recognize the model "${v.model}". Update Claude Code on this node, or pick another model.`
      : `Could not verify that ${claude} on this node supports the model "${v.model}" (${REASON_TEXT[reason]}). Try again, update Claude Code, or pick another model.`;
    if (!unsupported && !gate.refuseUnverified) {
      this.log("warn", `${message} Let through: refuseUnverified is false.`);
      return null;
    }
    return {
      code: unsupported
        ? "harness_model_unsupported"
        : "harness_model_unverified",
      message,
      detail: {
        harnessId: "claude-code",
        installedVersion: v.installedVersion,
        model: v.model,
        verdict: v.verdict,
        reason,
        checkedAt: v.checkedAt,
      },
    };
  }

  /** The live switch; the last known one should the reader ever throw. */
  private async readGate(): Promise<GateConfig> {
    try {
      this.lastGate = await this.deps.readGateConfig();
    } catch (error) {
      this.log("error", `the gate's switch is unreadable: ${describe(error)}`);
    }
    return this.lastGate;
  }

  private logOnce(
    state: BinaryState,
    topic: string,
    level: "error" | "warn",
    message: string
  ): void {
    if (state.logged.has(topic)) return;
    state.logged.add(topic);
    this.log(level, message);
  }

  private log(level: "error" | "warn" | "info", message: string): void {
    const text = `[${CATEGORY}] ${message}`;
    if (this.deps.errorLogger) {
      this.deps.errorLogger[level](text, { category: CATEGORY });
    } else {
      console[level](text);
    }
  }
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
