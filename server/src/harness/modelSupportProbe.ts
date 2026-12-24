// SPDX-License-Identifier: AGPL-3.0-only
import type { ChildProcess, SpawnOptions } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import {
  inOwnFolder,
  NotOwnPlaceError,
  type OwnFolder,
  removeOwnEntryInTurns,
} from "@hapi/protocol/ownFolder";
import {
  HARNESS_MODEL_PROBE_POSITIVE_CONTROL_ID,
  normalizeGatedClaudeModelId,
} from "@hapi/protocol";
import { harnessRegistry } from "./registry";

/**
 * The model probe (issue #6546): ask the installed Claude Code whether it knows
 * one model id, without a prompt, an account or a network.
 *
 * It starts the binary in SDK mode with `--model <base id>`, sends one
 * `get_context_usage` control request, closes stdin, and reads two things: the
 * context window in the reply, and the two warning lines Claude Code writes to
 * its debug file for a model it does not recognize. The measurements behind the
 * recipe are in `docs/internal/architecture/harness-model-support.md`.
 *
 * Containment. Each run gets its own folder, an environment built from scratch
 * (no credential can reach it), and its own process group, which is killed as a
 * whole at the end or at the timeout. A child that starts a new session of its
 * own (`setsid`) leaves the group and is not reaped here.
 *
 * `spawnImpl` has no default on purpose: only the production server passes the
 * real `spawn` (`server/src/web/server.ts`), so no test can start an installed
 * Claude Code by leaving something out.
 *
 * Never use `detectInstalledVersion` or `runDetectCommand` (`detection.ts`)
 * here: they pass no `env`, so their child inherits the server's whole
 * environment.
 */

export type ProbeSpawn = (
  command: string,
  args: readonly string[],
  options: SpawnOptions
) => ChildProcess;

export type ProbeFailure = "probe_failed" | "probe_timeout" | "option_rejected";

export type ProbeResult =
  | {
      ok: true;
      /** Claude Code warned that it does not recognize the model. */
      flagged: boolean;
      /** The window it reports; null when the reply held no usable number. */
      rawMaxTokens: number | null;
    }
  | {
      ok: false;
      failure: ProbeFailure;
      /** The first line of stderr, or the error's own message, for a log line. */
      detail?: string;
    };

interface ProbeRunArgs {
  /** The binary's REAL path (`BinaryIdentity.realPath`), never the symlink. */
  binary: string;
  /** This server process's own folder; see {@link modelProbeRoot}. */
  probeRoot: string;
}
export interface ModelProbeArgs extends ProbeRunArgs {
  /** A base id from `normalizeGatedClaudeModelId`, or a control id. */
  model: string;
}
export type VersionReadArgs = ProbeRunArgs;

/** The two functions the service is given; the server binds the real spawn. */
export type ModelProbeFn = (args: ModelProbeArgs) => Promise<ProbeResult>;
export type VersionReadFn = (args: VersionReadArgs) => Promise<string | null>;

const PROBE_TIMEOUT_MS = 15_000;
const VERSION_TIMEOUT_MS = 10_000;
/** How long to wait for the pipes to close once the process or group is dead. */
const DRAIN_MS = 2_000;
const MAX_OUTPUT_BYTES = 1024 * 1024;
const MAX_DETAIL_CHARS = 200;

/** Exactly one request; Claude Code exits by itself when stdin closes. */
const CONTEXT_USAGE_REQUEST = `${JSON.stringify({
  type: "control_request",
  request_id: "hapi-model-probe",
  request: { subtype: "get_context_usage" },
})}\n`;

// The patterns leave the apostrophes out, so a typographic one cannot break
// them. Each captures the id, which must equal the probed id exactly.
const FLAG_PATTERNS = [
  /recognize the model "([^"]+)"/g,
  /\[autocompact\] "([^"]+)" isn.t described by this version.s model catalog/g,
];
const OPTION_REJECTED =
  /unknown option|invalid .*option|Invalid --setting-sources/i;
const NATIVE_VERSION_PATH = /\/claude\/versions\/(\d+\.\d+\.\d+)$/;
const PROBE_ROOT_NAME = /^(\d+)-\d+$/;

/** `<dataDir>/tmp/model-probe`: the parent of every server process's folder. */
export function modelProbeParent(dataDir: string): string {
  return join(dataDir, "tmp", "model-probe");
}

/** This server process's own probe folder, created on first use. */
export function modelProbeRoot(dataDir: string, startMs: number): string {
  return join(modelProbeParent(dataDir), `${process.pid}-${startMs}`);
}

/**
 * The probe's whole environment, built from scratch and never copied: from the
 * server it takes PATH and LANG only. No credential, no `HAPI_*`, no
 * `ANTHROPIC_*`. `CLAUDE_CODE_DISABLE_UNKNOWN_MODEL_WINDOW_ENFORCEMENT` must
 * stay absent, because it hides both warning lines.
 */
export function buildProbeEnv(
  probeDir: string,
  base: Record<string, string | undefined> = process.env
): Record<string, string> {
  const home = join(probeDir, "home");
  const env: Record<string, string> = {
    HOME: home,
    XDG_STATE_HOME: join(home, ".local", "state"),
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_CACHE_HOME: join(home, ".cache"),
    XDG_DATA_HOME: join(home, ".local", "share"),
    TMPDIR: probeDir,
    TMP: probeDir,
    TEMP: probeDir,
    CLAUDE_CODE_TMPDIR: probeDir,
    CLAUDE_CONFIG_DIR: join(probeDir, "cfg"),
    DISABLE_AUTOUPDATER: "1",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    DISABLE_GROWTHBOOK: "1",
    DISABLE_TELEMETRY: "1",
    DISABLE_ERROR_REPORTING: "1",
  };
  if (base.PATH !== undefined) env.PATH = base.PATH;
  if (base.LANG !== undefined) env.LANG = base.LANG;
  return env;
}

function readWindow(stdout: string): { window: number | null } | null {
  for (const line of stdout.split("\n")) {
    if (!line.includes("control_response")) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    const message = parsed as {
      type?: unknown;
      response?: { subtype?: unknown; response?: { rawMaxTokens?: unknown } };
    } | null;
    if (message?.type !== "control_response") continue;
    if (message.response?.subtype !== "success") continue;
    const raw = message.response.response?.rawMaxTokens;
    return {
      window: Number.isSafeInteger(raw) && Number(raw) > 0 ? Number(raw) : null,
    };
  }
  return null;
}

function failed(failure: ProbeFailure, detail?: string): ProbeResult {
  const line = detail?.trim().split("\n")[0]?.slice(0, MAX_DETAIL_CHARS);
  return line ? { ok: false, failure, detail: line } : { ok: false, failure };
}

/**
 * Judge one finished run. `flagged: false` is the answer that lets a model
 * through, so it needs evidence: a success reply, exit code 0, and a debug file
 * with text in it. Every other ending is a failure.
 */
export function parseProbeResult(run: {
  model: string;
  stdout: string;
  stderr: string;
  /** null when the debug file could not be read. */
  debugText: string | null;
  exitCode: number | null;
}): ProbeResult {
  if (run.exitCode !== 0) {
    return failed(
      OPTION_REJECTED.test(run.stderr) ? "option_rejected" : "probe_failed",
      run.stderr
    );
  }
  const reply = readWindow(run.stdout);
  if (!reply) return failed("probe_failed", run.stderr || "no usage reply");
  const debugText = run.debugText;
  if (!debugText?.trim()) return failed("probe_failed", "no debug output");
  // Claude Code resolves the family name to a full id, and a warning would name
  // that one: for this control, a warning about any id counts.
  const anyId = run.model === HARNESS_MODEL_PROBE_POSITIVE_CONTROL_ID;
  const flagged = FLAG_PATTERNS.some(pattern =>
    [...debugText.matchAll(pattern)].some(m => anyId || m[1] === run.model)
  );
  return { ok: true, flagged, rawMaxTokens: reply.window };
}

// ─── Child processes ─────────────────────────────────────────

/** Process group ids (each the pid of its leader) of the running probes. */
const liveGroups = new Set<number>();
let refusingNew = false;

function killGroup(pgid: number | undefined): void {
  // Never signal group 0 (the server's own) or 1 (everything).
  if (pgid === undefined || !Number.isInteger(pgid) || pgid <= 1) return;
  try {
    process.kill(-pgid, "SIGKILL");
  } catch {
    // ESRCH: the whole group is already gone.
  }
}

/**
 * Kill every running probe, for shutdown. With `refuseNew` this process starts
 * no further probe either: a sweep over the catalog would otherwise start its
 * next one right after the kill, and leave it behind when the server exits.
 */
export function killLiveProbes(opts: { refuseNew?: boolean } = {}): void {
  if (opts.refuseNew) refusingNew = true;
  for (const pgid of liveGroups) killGroup(pgid);
}

/** Test seam: undo `killLiveProbes({ refuseNew: true })`. */
export function resetProbeShutdownForTests(): void {
  refusingNew = false;
}

interface CollectedRun {
  timedOut: boolean;
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

function collect(stream: NodeJS.ReadableStream | null): () => string {
  const chunks: Buffer[] = [];
  let size = 0;
  stream?.on("data", (chunk: Buffer | string) => {
    const room = MAX_OUTPUT_BYTES - size;
    if (room <= 0) return; // keep draining, so the child never blocks
    const bytes = Buffer.from(chunk as Buffer).subarray(0, room);
    size += bytes.length;
    chunks.push(bytes);
  });
  stream?.on("error", () => {});
  return () => Buffer.concat(chunks).toString("utf8");
}

function runToEnd(
  child: ChildProcess,
  input: string,
  timeoutMs: number
): Promise<CollectedRun> {
  return new Promise((resolve, reject) => {
    const pgid = child.pid;
    if (pgid !== undefined) liveGroups.add(pgid);
    const stdout = collect(child.stdout);
    const stderr = collect(child.stderr);
    let timedOut = false;
    let exitCode: number | null = null;
    let drain: ReturnType<typeof setTimeout> | undefined;
    let ended = false;

    const end = (error?: Error): void => {
      // Once only: a late `close` must not signal a group id that was reused.
      if (ended) return;
      ended = true;
      clearTimeout(limit);
      clearTimeout(drain);
      killGroup(pgid);
      if (pgid !== undefined) liveGroups.delete(pgid);
      child.stdout?.destroy();
      child.stderr?.destroy();
      if (error) reject(error);
      else resolve({ timedOut, exitCode, stdout: stdout(), stderr: stderr() });
    };
    const limit = setTimeout(() => {
      timedOut = true;
      killGroup(pgid);
      child.kill("SIGKILL"); // should it ever not lead a group of its own
      drain = setTimeout(end, DRAIN_MS);
    }, timeoutMs);

    child.on("error", end);
    child.on("exit", code => {
      exitCode = code;
      // A grandchild may still run and hold the pipes open: end the group now,
      // then give the pipes a moment to deliver what is in them.
      killGroup(pgid);
      clearTimeout(limit);
      clearTimeout(drain);
      drain = setTimeout(end, DRAIN_MS);
    });
    child.on("close", () => end());

    child.stdin?.on("error", () => {}); // EPIPE: it exited without reading
    child.stdin?.end(input);
  });
}

/** Make this server's probe folder; a link at a level of it is refused (#7627). */
function makeProbeRoot(probeRoot: string): void {
  const parent = dirname(probeRoot);
  const above = dirname(parent);
  const names = [above, parent, probeRoot].map(path => basename(path));
  inOwnFolder(dirname(above), names, () => undefined, true);
}

/** Run `binary` in a folder of its own, which is gone again afterwards. */
async function runContained(
  opts: ProbeRunArgs & {
    argv: (dir: string) => string[];
    input: string;
    timeoutMs: number;
    spawnImpl: ProbeSpawn;
  }
): Promise<CollectedRun & { debugText: string | null }> {
  if (refusingNew) throw new Error("the server is shutting down");
  makeProbeRoot(opts.probeRoot);
  const dir = await mkdtemp(join(opts.probeRoot, "probe-"));
  try {
    for (const name of ["home", "cfg", "cwd"]) {
      await mkdir(join(dir, name), { mode: 0o700 });
    }
    if (refusingNew) throw new Error("the server is shutting down");
    const child = opts.spawnImpl(opts.binary, opts.argv(dir), {
      cwd: join(dir, "cwd"),
      env: buildProbeEnv(dir),
      stdio: ["pipe", "pipe", "pipe"],
      detached: true, // its own process group
      shell: false,
    });
    const run = await runToEnd(child, opts.input, opts.timeoutMs);
    // Only now: the process has exited, so the file is complete.
    const debugText = await readFile(join(dir, "debug.log"), "utf8").catch(
      () => null
    );
    return { ...run, debugText };
  } finally {
    // What a failed removal leaves is swept at the next server start.
    await rm(dir, {
      recursive: true,
      force: true,
      maxRetries: 3,
      retryDelay: 50,
    }).catch(() => {});
  }
}

/**
 * Probe one model id. Total: every error is a failed result, never a throw. A
 * suffixed id is refused here as well, because its answer would be wrong rather
 * than missing (the suffix hides the warning).
 */
export async function runModelProbe(
  opts: ModelProbeArgs & { timeoutMs?: number; spawnImpl: ProbeSpawn }
): Promise<ProbeResult> {
  if (
    opts.model !== HARNESS_MODEL_PROBE_POSITIVE_CONTROL_ID &&
    normalizeGatedClaudeModelId(opts.model) !== opts.model
  ) {
    return failed("probe_failed", "not a base model id");
  }
  try {
    const run = await runContained({
      ...opts,
      timeoutMs: opts.timeoutMs ?? PROBE_TIMEOUT_MS,
      input: CONTEXT_USAGE_REQUEST,
      argv: dir => [
        "-p",
        "--bare",
        // Keeps a project settings file out, with the empty config folder.
        "--setting-sources",
        "user",
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        "--verbose",
        "--model",
        opts.model,
        "--debug-file",
        join(dir, "debug.log"),
        "--no-session-persistence",
      ],
    });
    if (run.timedOut) return failed("probe_timeout");
    return parseProbeResult({ ...run, model: opts.model });
  } catch (error) {
    return failed(
      "probe_failed",
      error instanceof Error ? error.message : String(error)
    );
  }
}

/**
 * The installed version. A native install carries it in its path
 * (`.../claude/versions/<x.y.z>`), so nothing runs; any other binary is asked
 * with `--version`, contained like a probe. Null on any failure.
 */
export async function runVersionRead(
  opts: VersionReadArgs & { timeoutMs?: number; spawnImpl: ProbeSpawn }
): Promise<string | null> {
  const native = NATIVE_VERSION_PATH.exec(opts.binary);
  if (native) return native[1];
  try {
    const run = await runContained({
      ...opts,
      timeoutMs: opts.timeoutMs ?? VERSION_TIMEOUT_MS,
      input: "",
      argv: () => ["--version"],
    });
    if (run.timedOut || run.exitCode !== 0) return null;
    const pattern = harnessRegistry.find(d => d.id === "claude-code")?.detect
      .version_regex;
    const match = pattern ? new RegExp(pattern).exec(run.stdout) : null;
    return match ? (match[1] ?? match[0]) : null;
  } catch {
    return null;
  }
}

/**
 * Remove the folders that dead server processes left under
 * {@link modelProbeParent} (a crash, or an exit in the middle of a probe).
 * Called once at server start. Never touches this process's folder or that of a
 * live process, and nothing outside the parent: where the parent, or the folder
 * above it, is something else, it is left alone with one line (#7627). Total;
 * returns how many it removed.
 */
export async function sweepDeadProbeFolders(
  probeParent: string
): Promise<number> {
  const above = dirname(probeParent);
  const names = [basename(above), basename(probeParent)];
  try {
    return await inOwnFolder(dirname(above), names, removeDeadProbeFolders);
  } catch (error) {
    // None was ever made, or it cannot be read: nothing to sweep.
    if (error instanceof NotOwnPlaceError) {
      console.warn(`[model-probe] ${error.message}`);
    }
    return 0;
  }
}

async function removeDeadProbeFolders(parent: OwnFolder): Promise<number> {
  let removed = 0;
  for (const entry of await readdir(parent.inside, { withFileTypes: true })) {
    const pid = Number(PROBE_ROOT_NAME.exec(entry.name)?.[1]);
    if (!entry.isDirectory() || !(pid > 1) || pid === process.pid) continue;
    try {
      process.kill(pid, 0);
      continue; // alive
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") continue;
    }
    try {
      // A probe of the dead server may still run, and write here.
      await removeOwnEntryInTurns(parent, entry.name);
      removed++;
    } catch (error) {
      // Left for the next start.
      const why = error instanceof Error ? error.message : String(error);
      const place = join(parent.path, entry.name);
      console.warn(`[model-probe] could not remove ${place}: ${why}`);
    }
  }
  return removed;
}
