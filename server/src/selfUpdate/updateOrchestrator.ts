// SPDX-License-Identifier: AGPL-3.0-only
import { execFile } from "node:child_process";
import type {
  HarnessDetectionState,
  HarnessRegistry,
  InstallFlavor,
} from "@hapi/protocol";
import type { SyncEngine } from "../sync/syncEngine";
import type { Store } from "../store";
import type { AuditOutcome } from "../store/auditStore";
import { compareSemver } from "../harness/changelogParser";
import type { InstanceKind } from "@hapi/protocol/instanceKind";
import { getServerInstanceKind } from "../services/serverInstanceKind";
import {
  buildExecEnv,
  detectInstallFlavor,
  resolveHarnessBinary,
  versionsFile,
} from "./binaryResolver";
import { ALLOWLIST_LATEST_MAX_AGE_MS } from "../harness/freshnessBounds";

/**
 * Self-update orchestrator (issue #1774, Sub E of epic #1769, Tasks 3/4/5).
 *
 * The SERVER process (NOT a Claude session — inode semantics protect every
 * in-flight `claude`, including the admin's driving session) runs the harness's
 * code-defined update/rollback command via argv-form `execFile`. Pure
 * orchestration over injected deps (no globals) — the sibling `impactOrchestrator`
 * shape.
 *
 * Sequence (`run`, mended by #6553): in-flight lock → descriptor → a scoped
 * `detectNow`, so the row is fresh before it is read (#6549 R11) → target: the
 * version allowlist with a latest reading no older than
 * `ALLOWLIST_LATEST_MAX_AGE_MS`, or the version the audit rows name as the way
 * back → already there: nothing runs → the command from the per-kind template →
 * a `started` audit row; no row, no install → [pause new sessions, for an npm
 * command only] → execFile → the version is read AGAIN after every end, and that
 * reading decides the result, not the exit number → the rollback slot, for an
 * older Hapimatic → archive the #1772 companion (R7) → in `finally`: the end
 * row, the end of the pause, the lock, each on its own. The command NEVER comes
 * from the request, it is resolved from the code-defined registry (R11).
 */

/** The result of an `execFile` run. `code === 0` is success; a positive code is
 *  a non-zero exit; `null` is a spawn failure (ENOENT) or a timeout kill. */
export interface ExecResult {
  stdout: string;
  stderr: string;
  code: number | null;
  /** The command ran into its limit and was killed (#6553). */
  timedOut?: boolean;
}

/** Injectable `execFile` — resolves (never rejects) so the orchestrator can
 *  audit a failure rather than unwind. */
export type ExecFileFn = (
  bin: string,
  args: string[],
  opts: { timeoutMs: number; killGraceMs: number; env: NodeJS.ProcessEnv }
) => Promise<ExecResult>;

/** Error codes the route maps to HTTP status. */
export type UpdateErrorCode =
  | "test_instance" // 409 — a test instance changes no node-wide harness (#6977)
  | "update_in_flight" // 409 — a concurrent update/rollback holds the lock
  | "unknown_harness" // 404 — harnessId not in the registry
  | "version_mismatch" // 409 — requested version != detected latest (anti-downgrade)
  | "no_prior_version" // 409 — the audit rows name no version to go back to
  | "way_back_changed" // 409: the button named another version than the rows, or none
  | "binary_not_found" // 500 — the harness binary could not be resolved (OR-1)
  | "invalid_version" // 400 — version failed the injection-safe allowlist
  | "exec_failed" // 500: the install/rollback command exited non-zero
  // #6553. Before the command:
  | "newer_installed" // 409: the installed version is newer than the target
  | "cannot_record" // 500: the `started` row could not be written; nothing ran
  // #6553. After it, from the version read again:
  | "not_changed" // 500: the command ended well and changed nothing
  | "other_version" // 500: a third version is installed now
  | "not_readable" // 500: the program does not answer after the command
  // #6553. The causes of a failed command that changed nothing (`disk_full`
  // also when the version could not be read after it):
  | "timed_out"
  | "no_permission"
  | "disk_full"
  | "no_network";

/** The orchestrator's discriminated result (the route maps it to HTTP; the wire
 *  response is snake_case and NEVER echoes the command — R11). */
export type UpdateResult =
  /** `already` (#6553): the target was installed, so nothing ran. */
  | { ok: true; newVersion: string | null; already?: true }
  | { ok: false; code: UpdateErrorCode; detail?: string };

/** Regex allowlist for a substitutable version token. Rejects any shell
 *  metacharacter (`;`, `$()`, backtick, space, `/`, `~`, `&`, `|`) — the argv
 *  array + shell-less execFile is the structural defense; this is the belt. */
const VERSION_RE = /^(stable|latest|[0-9]+\.[0-9]+\.[0-9]+(-[\w.]+)?)$/;

/** Default update timeout — a native `claude install` can be slow (download +
 *  unpack). Overridable via env for tuning without a redeploy. */
const DEFAULT_UPDATE_TIMEOUT_MS = process.env.HAPI_HARNESS_UPDATE_TIMEOUT_MS
  ? parseInt(process.env.HAPI_HARNESS_UPDATE_TIMEOUT_MS, 10)
  : 300_000;

/** How long a command may take to clean up after its limit, before it is killed
 *  (#6553). npm moves the old package aside and puts it back on the soft signal
 *  (measured: 6 s); killed at once, it left the machine without the program. */
const KILL_GRACE_MS = 60_000;

/** Added to twice the command's limit for the age at which a lock counts as left
 *  behind by a dead hub (#6553, F3): 15 min at the default limit. */
const LOCK_MARGIN_MS = 5 * 60_000;

/** Chars of stderr to retain in the audit `detail` / diagnostic. */
const STDERR_TAIL_LEN = 500;

/**
 * Task 4 — build an injection-safe argv from a command template. PURE (no
 * filesystem): validates every substitutable version against `VERSION_RE`,
 * substitutes `{version}` / `{prior_version}`, then splits on whitespace into
 * `[binToken, ...args]`. Throws `InvalidVersionError` on a bad version and a
 * plain Error on an unsubstituted placeholder or empty template.
 */
export class InvalidVersionError extends Error {
  constructor(value: string) {
    super(`invalid version token: ${JSON.stringify(value)}`);
    this.name = "InvalidVersionError";
  }
}

export function buildArgv(
  template: string,
  vars: { version?: string; priorVersion?: string }
): { binToken: string; args: string[] } {
  for (const v of [vars.version, vars.priorVersion]) {
    if (v !== undefined && !VERSION_RE.test(v)) {
      throw new InvalidVersionError(v);
    }
  }
  let substituted = template;
  if (vars.version !== undefined) {
    substituted = substituted.split("{version}").join(vars.version);
  }
  if (vars.priorVersion !== undefined) {
    substituted = substituted.split("{prior_version}").join(vars.priorVersion);
  }
  if (/\{[a-z_]+\}/.test(substituted)) {
    throw new Error(`unsubstituted placeholder in template: ${substituted}`);
  }
  const tokens = substituted.trim().split(/\s+/).filter(Boolean);
  const [binToken, ...args] = tokens;
  if (!binToken) throw new Error("empty command template");
  return { binToken, args };
}

/** What the output of a failed install names as its cause, in this order: a full
 *  disk also makes other writes fail with other words. */
const CAUSES: ReadonlyArray<[RegExp, UpdateErrorCode]> = [
  [
    /\bENOSPC\b|no space left on device|\bEDQUOT\b|quota exceeded/i,
    "disk_full",
  ],
  [/\bEACCES\b|\bEPERM\b|permission denied/i, "no_permission"],
  [
    /\b(ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENETUNREACH|EHOSTUNREACH)\b|getaddrinfo|could not resolve host|network (is )?unreachable|network (error|timeout)|fetch failed/i,
    "no_network",
  ],
];

function causeOf(result: ExecResult): UpdateErrorCode {
  if (result.timedOut) return "timed_out";
  const output = `${result.stderr}\n${result.stdout}`;
  return CAUSES.find(([words]) => words.test(output))?.[1] ?? "exec_failed";
}

/** The installed version, only when it was read at `since` or later; else null:
 *  the row of a program that does not answer keeps an old one (#6553, R4). */
function readSince(
  state: HarnessDetectionState | null,
  since: number
): string | null {
  const at = state?.installed_checked_at ?? null;
  return at !== null && at >= since ? (state?.installed_version ?? null) : null;
}

/** The default real `execFile` — resolves with the captured output + exit code,
 *  NEVER rejects (a non-zero exit or a spawn failure becomes a result the
 *  orchestrator audits). */
const defaultExecFile: ExecFileFn = (bin, args, opts) =>
  new Promise<ExecResult>(resolve => {
    let hardKill: ReturnType<typeof setTimeout> | undefined;
    try {
      const child = execFile(
        bin,
        args,
        {
          timeout: opts.timeoutMs, // sends the soft signal, SIGTERM
          encoding: "utf-8",
          env: opts.env,
          maxBuffer: 10 * 1024 * 1024,
        },
        (error, stdout, stderr) => {
          clearTimeout(hardKill);
          if (!error) {
            resolve({ stdout: stdout ?? "", stderr: stderr ?? "", code: 0 });
            return;
          }
          const errAny = error as NodeJS.ErrnoException & {
            code?: number | string;
          };
          // A numeric `code` is the process exit code; a string code (ENOENT,
          // etc.) or a signal kill (timeout) is a spawn/kill failure → null.
          const numericCode =
            typeof errAny.code === "number" ? errAny.code : null;
          const stderrCombined =
            (stderr && stderr.length > 0 ? stderr : "") ||
            errAny.message ||
            String(error);
          resolve({
            stdout: stdout ?? "",
            stderr: stderrCombined,
            code: numericCode,
            // An outgrown `maxBuffer` carries a string code and is no timeout.
            timedOut: error.killed === true && typeof errAny.code !== "string",
          });
        }
      );
      // #6553: a command that ignores the soft signal must end too, because the
      // lock's age counts on it.
      hardKill = setTimeout(
        () => child.kill("SIGKILL"),
        opts.timeoutMs + opts.killGraceMs
      );
    } catch (err) {
      // Bun throws at once for a file the system cannot start (ENOEXEC), as a
      // program that was cut off half-way: a failed command like any other.
      const stderr = err instanceof Error ? err.message : String(err);
      resolve({ stdout: "", stderr, code: null });
    }
  });

/** The store surface the orchestrator needs (narrow for testability). */
type OrchestratorStore = Pick<
  Store,
  "harness" | "audit" | "updateStatus" | "impactAnalysis"
>;

export interface UpdateOrchestratorDeps {
  engine: Pick<SyncEngine, "getSession" | "archiveSession">;
  store: OrchestratorStore;
  /** The code-defined registry — the command source of truth (R11). */
  registry: HarnessRegistry;
  /** `federationConfig?.nodeId ?? "standalone"` — the SAME value #1770's poll +
   *  the detection state stamp. */
  nodeId: string;
  /** Re-run detection before the command and after every end of it, good or
   *  bad (#6553). Injected from the poll service's `detectNow`. */
  detectNow: (harnessId: string) => Promise<void>;
  /** Injectable execFile (default the real one). */
  execFileFn?: ExecFileFn;
  /** Injectable binary resolver (default `resolveHarnessBinary`). */
  resolveBinary?: (name: string) => string | null;
  /** Injectable flavor detector (default `detectInstallFlavor`). */
  detectFlavor?: (resolvedPath: string) => InstallFlavor;
  /** Injectable lookup of a noted version's own file (default `versionsFile`). */
  versionsFile?: (version: string) => string | null;
  /** Injectable exec-env builder (default `buildExecEnv`). */
  buildEnv?: () => NodeJS.ProcessEnv;
  /** Injectable clock (default `() => Date.now()`). */
  now?: () => number;
  /** Update/rollback timeout (ms). Default 5 min. */
  timeoutMs?: number;
  /** After the timeout: the time to clean up before the hard kill. Default 60 s. */
  killGraceMs?: number;
  /** #6977: this server's instance kind; default the boot reading. */
  getInstanceKind?: () => InstanceKind;
  /** Optional spawn-quiesce (Task 10), for an npm command only (#6553, D4).
   *  Default no-ops, the flow is correct without them; they only narrow the
   *  spawn race while npm replaces the package's files (R9/KD-2). */
  pauseSpawning?: () => Promise<void>;
  resumeSpawning?: () => Promise<void>;
}

function firstToken(cmd: string): string {
  return cmd.trim().split(/\s+/)[0] ?? "";
}

function tail(s: string): string {
  return s.length > STDERR_TAIL_LEN ? s.slice(-STDERR_TAIL_LEN) : s;
}

/** One line for a step of the `finally` that failed (#6553, F7). */
function logStepFailure(step: string, err: unknown): void {
  console.error(
    `[harness-update] ${step} failed: ${err instanceof Error ? err.message : String(err)}`
  );
}

function appendDetail(base: string | null, extra: string): string {
  return base ? `${base}; ${extra}` : extra;
}

export class UpdateOrchestrator {
  private readonly engine: UpdateOrchestratorDeps["engine"];
  private readonly store: OrchestratorStore;
  private readonly registry: HarnessRegistry;
  private readonly nodeId: string;
  private readonly detectNowFn: (harnessId: string) => Promise<void>;
  private readonly execFileFn: ExecFileFn;
  private readonly resolveBinary: (name: string) => string | null;
  private readonly detectFlavor: (resolvedPath: string) => InstallFlavor;
  private readonly versionsFile: (version: string) => string | null;
  private readonly buildEnv: () => NodeJS.ProcessEnv;
  private readonly now: () => number;
  private readonly timeoutMs: number;
  private readonly killGraceMs: number;
  private readonly lockMaxAgeMs: number;
  private readonly getInstanceKind: () => InstanceKind;
  private readonly pauseSpawning?: () => Promise<void>;
  private readonly resumeSpawning?: () => Promise<void>;

  constructor(deps: UpdateOrchestratorDeps) {
    this.engine = deps.engine;
    this.store = deps.store;
    this.registry = deps.registry;
    this.nodeId = deps.nodeId;
    this.detectNowFn = deps.detectNow;
    this.execFileFn = deps.execFileFn ?? defaultExecFile;
    this.resolveBinary = deps.resolveBinary ?? resolveHarnessBinary;
    this.detectFlavor = deps.detectFlavor ?? (p => detectInstallFlavor(p));
    this.versionsFile = deps.versionsFile ?? (v => versionsFile(v));
    this.buildEnv = deps.buildEnv ?? buildExecEnv;
    this.now = deps.now ?? (() => Date.now());
    this.timeoutMs = deps.timeoutMs ?? DEFAULT_UPDATE_TIMEOUT_MS;
    this.killGraceMs = deps.killGraceMs ?? KILL_GRACE_MS;
    this.lockMaxAgeMs = 2 * this.timeoutMs + LOCK_MARGIN_MS;
    this.getInstanceKind = deps.getInstanceKind ?? getServerInstanceKind;
    this.pauseSpawning = deps.pauseSpawning;
    this.resumeSpawning = deps.resumeSpawning;
  }

  /** Apply an update to `targetVersion` (which MUST equal the detected latest). */
  async runUpdate(params: {
    nodeId: string;
    harnessId: string;
    targetVersion: string;
    actor: string | null;
  }): Promise<UpdateResult> {
    return this.run({ ...params, action: "update" });
  }

  /** Go back to the version the audit rows name. `namedVersion` is what the
   *  pressed button said: it is only compared with them, and when they name
   *  another one, nothing runs. Null: a page from before #6553, which cannot
   *  say it, so nothing runs either. */
  async runRollback(params: {
    nodeId: string;
    harnessId: string;
    namedVersion: string | null;
    actor: string | null;
  }): Promise<UpdateResult> {
    const { namedVersion, ...rest } = params;
    return this.run({
      ...rest,
      action: "rollback",
      targetVersion: namedVersion,
    });
  }

  /**
   * The shared update/rollback body. `action` selects the descriptor template
   * family and the audit `action`. A press installs what its button names, or
   * nothing: `targetVersion` must be the detected latest for an update, and the
   * version the audit rows name ({@link AuditStore.wayBack}) for a rollback.
   */
  private async run(params: {
    nodeId: string;
    harnessId: string;
    actor: string | null;
    action: "update" | "rollback";
    targetVersion: string | null;
  }): Promise<UpdateResult> {
    // 0. A test instance changes no harness (#6977): the binaries are node-wide and run
    //    the node's real sessions, and `claude install` also takes the host login's
    //    refresh lock. Refused before the in-flight lock; no audit row, as for every
    //    refusal before the exec.
    if (this.getInstanceKind() === "test") {
      console.log(
        `[harness-update] ${params.action} of ${JSON.stringify(params.harnessId)} refused on a test instance (#6977)`
      );
      return { ok: false, code: "test_instance" };
    }

    const { nodeId, harnessId, actor, action } = params;

    // 1. Acquire the in-flight lock (the 409 producer). A held lock means a
    //    concurrent update/rollback is running — refuse before any state change.
    //    A lock that a dead hub left is taken over by its age (#6553, F3).
    const lockedAt = this.now();
    if (
      !this.store.updateStatus.tryAcquire(
        nodeId,
        harnessId,
        lockedAt,
        this.lockMaxAgeMs
      )
    ) {
      return { ok: false, code: "update_in_flight" };
    }

    let installedBefore: string | null = null;
    let toVersion: string | null = params.targetVersion;
    let outcome: AuditOutcome = "failure";
    let detail: string | null = null;
    let newVersion: string | null = null;
    let errorCode: UpdateErrorCode | undefined;
    let started = false; // an end row is owed iff the `started` row was written
    let endedAt: number | null = null; // when the command ended
    let paused = false;

    try {
      // 2. Descriptor from the REGISTRY (never the request — R11).
      const descriptor = this.registry.find(d => d.id === harnessId);
      if (!descriptor) {
        errorCode = "unknown_harness";
        detail = `unknown harness: ${harnessId}`;
        return { ok: false, code: errorCode, detail };
      }

      // 2b. Pre-read pass (#6549 R11, XR-1 D1): a scoped detection, run after
      //     anything already in this harness's lane, so step 3 reads the
      //     version on disk now and the `started` row (step 5) names it. A
      //     throw is recorded in `detail` and the run continues with the
      //     stored row (the latest-age check below still applies). What the
      //     page offers is taken before it, because this read can change it.
      const offered =
        action === "rollback" ? this.offeredWayBack(nodeId, harnessId) : null;
      const preReadAt = this.now();
      try {
        await this.detectNowFn(harnessId);
      } catch (err) {
        detail = appendDetail(
          detail,
          `pre-read detectNow failed: ${err instanceof Error ? err.message : String(err)}`
        );
      }

      // 3. Read current state + resolve the target version for this action.
      //    This one row feeds both the allowlist and the way back. `answered`
      //    is null when the program did not answer just now: the row then keeps
      //    the version it had (#6553).
      const state = this.store.harness.getDetectionState(nodeId, harnessId);
      installedBefore = state?.installed_version ?? null;
      const answered = readSince(state, preReadAt);

      if (action === "update") {
        // Version allowlist (anti-downgrade / poisoned-registry defense): the
        // requested target MUST equal the detection state's latest_version.
        if (!state || state.latest_version !== params.targetVersion) {
          errorCode = "version_mismatch";
          detail = `requested ${params.targetVersion ?? "null"} != detected latest ${
            state?.latest_version ?? "unknown"
          }`;
          return { ok: false, code: errorCode, detail };
        }
        // #6549 R11: a latest reading that is missing or older than the bound
        // is refused (the status read keeps an old latest on a failed fetch,
        // so without this an outage could keep a target alive without limit).
        // Same code as the version check, so the route's codes do not change.
        const latestAt = state.latest_checked_at ?? null;
        if (
          latestAt === null ||
          this.now() - latestAt > ALLOWLIST_LATEST_MAX_AGE_MS
        ) {
          errorCode = "version_mismatch";
          detail = "latest reading is missing or older than 24 h";
          return { ok: false, code: errorCode, detail };
        }
        toVersion = params.targetVersion;
      } else {
        // The target of a way back comes EXCLUSIVELY from this machine's rows:
        // the version they offered to the page, or the one they name after the
        // read above. The button must have said one of the two.
        const button = params.targetVersion;
        const reread = this.offeredWayBack(nodeId, harnessId);
        if (offered === null && reread === null) {
          errorCode = "no_prior_version";
          detail = "no version to go back to";
          return { ok: false, code: errorCode, detail };
        }
        if (button === null || (button !== offered && button !== reread)) {
          errorCode = "way_back_changed";
          detail = `the button named ${button ?? "no version"}, the rows ${offered ?? "none"}, then ${reread ?? "none"}`;
          return { ok: false, code: errorCode, detail };
        }
        toVersion = button;
      }

      // 3b. Already there, or newer (#6553, F1 + R14). Only a version the
      //     program itself just gave counts: an order for a broken program
      //     whose row still reads the newest number must repair it.
      if (answered !== null && answered === toVersion) {
        return { ok: true, newVersion: answered, already: true };
      }
      if (
        action === "update" &&
        answered !== null &&
        toVersion !== null &&
        compareSemver(toVersion, answered) < 0
      ) {
        errorCode = "newer_installed";
        detail = `installed ${answered} is newer than ${toVersion}`;
        return { ok: false, code: errorCode, detail };
      }

      // 4. Resolve the harness binary + install flavor + the per-flavor template.
      //    A way back works without the program (#6553): its kind then comes from
      //    the newest `started` row, else from the noted version's own file.
      const binaryName = firstToken(descriptor.detect.cmd);
      const harnessBinary = this.resolveBinary(binaryName);
      const notedFile =
        action === "rollback" &&
        answered === null &&
        binaryName === "claude" &&
        toVersion !== null
          ? this.versionsFile(toVersion)
          : null;
      const flavor = harnessBinary
        ? this.detectFlavor(harnessBinary)
        : action === "rollback"
          ? (this.store.audit.lastInstallKind(nodeId, harnessId) ??
            (notedFile ? "native" : null))
          : null;
      if (!flavor) {
        errorCode = "binary_not_found";
        detail = `cannot resolve harness binary '${binaryName}' (OR-1)`;
        return { ok: false, code: errorCode, detail };
      }
      const template = descriptor.install_flavors[flavor][action].cmd;

      let argv: { binToken: string; args: string[] };
      try {
        argv = buildArgv(
          template,
          action === "update"
            ? { version: toVersion ?? undefined }
            : { priorVersion: toVersion ?? undefined }
        );
      } catch (err) {
        errorCode =
          err instanceof InvalidVersionError
            ? "invalid_version"
            : "exec_failed";
        detail = err instanceof Error ? err.message : String(err);
        return { ok: false, code: errorCode, detail };
      }

      // The exec binary is the TEMPLATE's bin token: `npm` is looked up here,
      // `claude` is the binary found above. For a way back, a `claude` that does
      // not answer is replaced by the noted version's own file when it is there.
      const execBin =
        argv.binToken === binaryName
          ? (notedFile ?? harnessBinary)
          : this.resolveBinary(argv.binToken);
      if (!execBin) {
        errorCode = "binary_not_found";
        detail = `cannot resolve exec binary '${argv.binToken}' (OR-1)`;
        return { ok: false, code: errorCode, detail };
      }

      // 5. Write down what is about to happen (#6553, F8 + R16): from this row
      //    the way back is read, also when the hub dies during the command.
      //    When it cannot be written, nothing is installed.
      try {
        this.store.audit.append({
          timestamp: this.now(),
          actor,
          node_id: nodeId,
          harness_id: harnessId,
          action,
          from_version: installedBefore,
          to_version: toVersion,
          outcome: "started",
          detail: `kind=${flavor}`,
        });
        started = true;
      } catch (err) {
        errorCode = "cannot_record";
        detail = `started row: ${err instanceof Error ? err.message : String(err)}`;
        return { ok: false, code: errorCode, detail };
      }

      // 6. Optional spawn-quiesce (best-effort, a pause failure must not abort
      //    the update). Only for an npm command, which replaces the package's
      //    files in place; `claude install` moves one link (#6553, D4). Decided
      //    by the command's program, not the install kind: the registry's
      //    native command of the other harnesses is npm too.
      if (argv.binToken === "npm" && this.pauseSpawning) {
        try {
          await this.pauseSpawning();
          paused = true;
        } catch (err) {
          detail = appendDetail(
            detail,
            `pauseSpawning failed: ${err instanceof Error ? err.message : String(err)}`
          );
        }
      }

      // 7. Execute the privileged command (argv-form, no shell — R3).
      const result = await this.execFileFn(execBin, argv.args, {
        timeoutMs: this.timeoutMs,
        killGraceMs: this.killGraceMs,
        env: this.buildEnv(),
      });
      const commandEnd = this.now();
      endedAt = commandEnd;
      const failed = result.code !== 0;
      if (failed) {
        detail = appendDetail(
          detail,
          `${flavor} '${argv.binToken}' exited ${result.code ?? "null"}: ${tail(
            result.stderr
          )}`
        );
      }

      // 8. Read the version again after EVERY end, good or bad (#6553, F1, F2,
      //    R4, R15). Only a reading made after the command's end counts.
      const readAgain = async (): Promise<string | null> => {
        // Its own time, not the command's end: the wall clock can step back.
        const since = this.now();
        try {
          await this.detectNowFn(harnessId);
          return readSince(
            this.store.harness.getDetectionState(nodeId, harnessId),
            since
          );
        } catch (err) {
          detail = appendDetail(
            detail,
            `detectNow failed: ${err instanceof Error ? err.message : String(err)}`
          );
          return null;
        }
      };
      let reading = await readAgain();
      // The first start of a new program can outlast the reading's limit on a
      // small machine: after a good end it is asked once more.
      if (reading === null && !failed) reading = await readAgain();

      // 8b. The slot, for an older Hapimatic; a run that lost its lock leaves
      //     it to the run that took it over.
      try {
        if (this.store.updateStatus.holds(nodeId, harnessId, lockedAt)) {
          this.store.harness.setPriorVersion(
            nodeId,
            harnessId,
            this.store.audit.wayBack(
              nodeId,
              harnessId,
              { version: reading, checkedAt: commandEnd },
              state?.prior_version ?? null
            )
          );
        }
      } catch (err) {
        detail = appendDetail(
          detail,
          `slot not written: ${err instanceof Error ? err.message : String(err)}`
        );
      }

      // 8c. The reading decides, not the exit number.
      if (reading !== toVersion) {
        const cause = failed ? causeOf(result) : null;
        if (reading === null) {
          // On a full disk the reading cannot be stored either, so its age
          // says nothing about the program.
          errorCode = cause === "disk_full" ? cause : "not_readable";
        } else if (reading === installedBefore) {
          errorCode = cause ?? "not_changed";
        } else {
          errorCode = "other_version";
        }
        detail = appendDetail(
          detail,
          `${errorCode}: installed reads ${reading ?? "nothing"}`
        );
        return { ok: false, code: errorCode, detail };
      }
      outcome = "success";
      newVersion = reading;

      // 9. (update only) Archive the #1772 companion for the just-updated range
      //    (R7). A throw here is likewise recorded, not fatal.
      if (action === "update") {
        try {
          await this.archiveCompanion(
            nodeId,
            harnessId,
            installedBefore,
            toVersion
          );
        } catch (err) {
          detail = appendDetail(
            detail,
            `archiveCompanion failed: ${err instanceof Error ? err.message : String(err)}`
          );
        }
      }

      return { ok: true, newVersion };
    } finally {
      // Three steps, each on its own (#6553, F7): on a full disk the first one
      // throws, and the pause and the lock must still end.
      // An end row for EVERY started command (R6). When it cannot be written,
      // the `started` row still stands. A refusal before that one writes no row.
      // Its time is the command's end, because the way back asks whether a
      // reading was made after it.
      if (started) {
        try {
          this.store.audit.append({
            timestamp: endedAt ?? this.now(),
            actor,
            node_id: nodeId,
            harness_id: harnessId,
            action,
            from_version: installedBefore,
            to_version: toVersion,
            outcome,
            detail,
          });
        } catch (err) {
          logStepFailure(`end row (${outcome}) of ${harnessId}`, err);
        }
      }
      // End the pause, also after a throw; not while the run that took this
      // lock over still goes, because the pause may be its own by now. When
      // that run has ended, it may have ended without a pause.
      if (paused && this.resumeSpawning) {
        let takenOver = false;
        try {
          const lock = this.store.updateStatus;
          takenOver =
            lock.getStatus(nodeId, harnessId) === "updating" &&
            !lock.holds(nodeId, harnessId, lockedAt);
        } catch {
          // Not known: end the pause, because it must never stay behind.
        }
        try {
          if (!takenOver) await this.resumeSpawning();
        } catch (err) {
          logStepFailure("end of the pause", err);
        }
      }
      try {
        this.store.updateStatus.release(nodeId, harnessId, lockedAt);
      } catch (err) {
        logStepFailure(`freeing the lock of ${harnessId}`, err);
      }
    }
  }

  /** The version "go back" leads to by the stored reading: what the status page
   *  shows on the button (`HarnessPollService.getStatus`). */
  private offeredWayBack(nodeId: string, harnessId: string): string | null {
    const state = this.store.harness.getDetectionState(nodeId, harnessId);
    return this.store.audit.wayBack(
      nodeId,
      harnessId,
      {
        version: state?.installed_version ?? null,
        checkedAt: state?.installed_checked_at ?? null,
      },
      state?.prior_version ?? null
    );
  }

  /**
   * Task 5 — archive the #1772 companion for `(nodeId, harnessId, from→to)` if
   * one exists and is still active. Reuses the EXISTING engine method — E writes
   * no archive/reconnect code. `reapRemoteWindow` reaps the launcher's window B
   * (terminal archive); `preserveForReconnect` tags window A `@hapi_archive` so
   * the daemon's orphan reaper KEEPS it reconnectable (R7/R8) — the #2683
   * archive-for-reconnect semantics the manual archive route uses.
   */
  private async archiveCompanion(
    nodeId: string,
    harnessId: string,
    from: string | null,
    to: string | null
  ): Promise<void> {
    if (!to) return;
    const row = this.store.impactAnalysis.getByRange(
      nodeId,
      harnessId,
      from ?? "",
      to
    );
    // Raw sqlite rows keep snake_case columns — reading a camelCase
    // `peerSessionId` would be undefined and silently skip the archive (R7).
    const sid = row?.peer_session_id;
    if (!sid) return; // no companion for this range — nothing to archive.
    if (!this.engine.getSession(sid)?.active) return; // already gone — skip.
    await this.engine.archiveSession(sid, {
      reapRemoteWindow: true,
      preserveForReconnect: true,
    });
  }
}
