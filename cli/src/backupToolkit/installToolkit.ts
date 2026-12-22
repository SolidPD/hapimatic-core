// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Installs the backup toolkit this build carries on a cloud VM whose own is older
 * (issue #6246, Task 9: T9-b and T9-d), so an ordinary binary update brings a backup fix
 * to the VM with no SSH (ruling Z1). The daemon calls it once per start and never waits
 * for it. The files come from `toolkitBundle.generated.ts`; at version 0 there are none.
 *
 * WHERE it runs: only where every line of {@link skipReason} holds: a real instance on a
 * cloud VM, not a gateway host, backups already set up, and this instance's data folder
 * the one the backup reads (the daemon has no "primary instance" flag; that rule is it).
 *
 * WHEN it writes: only once this build is there to stay. The updater starts the new server
 * and daemon together and rolls both back when the version check fails
 * (scripts/update-hapimatic.sh `apply_swap`), so a toolkit installed at daemon boot could
 * outlive a build that was taken back (premise P-6). The server must therefore answer with
 * this build's version for {@link SERVER_SETTLE_MS} without a gap. And never under a
 * running backup, which reads its other files while it runs.
 *
 * HOW it writes: every file is written beside its target and checked (sha256, `bash -n`)
 * before the first rename. The units go in first and systemd reads them; then, if no
 * backup has begun, the scripts and lists, all at once. `backup.sh` carries the installed
 * version and is renamed last, so a stop part way leaves the old version and the next
 * daemon start installs again.
 *
 * It never enables or starts a unit, never writes the backup's settings, never lowers a
 * version, and never throws. `HAPI_BACKUP_TOOLKIT_INSTALL=0` on the daemon turns it off.
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmod,
  copyFile,
  mkdir,
  open,
  readFile,
  realpath,
  rename,
  rm,
  stat,
} from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { readVmTier } from "@hapi/protocol/tenantMode";
import { configuration } from "@/configuration";
import type { DaemonContext } from "@/daemon/daemonContext";
import { logger } from "@/ui/logger";
import { CLI_VERSION } from "@/version";
import {
  BACKUP_TOOLKIT_BUNDLE,
  type BackupToolkitBundle,
  type BackupToolkitFile,
} from "./toolkitBundle.generated";

/** How long the server must answer with this build's version, unbroken, before a write. */
export const SERVER_SETTLE_MS = 60_000;
/** Between two looks at the server (and, once it has settled, at the backup). */
export const POLL_MS = 15_000;
/** Past the backup unit's own 6 h limit; the next daemon start tries again. */
export const GIVE_UP_AFTER_MS = 8 * 60 * 60_000;

const KILL_SWITCH = "HAPI_BACKUP_TOOLKIT_INSTALL";
const OFF = new Set(["0", "false", "off", "no"]);
const VERSION_CARRIER = ".local/bin/backup.sh";
const UNIT_DIR = ".config/systemd/user/";
const BACKUP_ENV = ".config/hapimatic-backup/env";
const GATEWAY_ENV = ".config/hapimatic-gateway/env";
const STATE_DIR = ".local/state/hapimatic-backup";
const RECORD = `${STATE_DIR}/toolkit.json`;

export type ToolkitInstallResult =
  | { kind: "installed"; from: number; version: number }
  | { kind: "skipped" | "gave-up" | "failed"; reason: string };

export interface ToolkitInstallDeps {
  bundle: BackupToolkitBundle;
  /** This build's version: what the server must report, and what the record names. */
  build: string;
  home: string;
  env: Record<string, string | undefined>;
  instanceKind: string | undefined;
  /** The data folder this daemon serves (`configuration.happyHomeDir`). */
  daemonHome: string;
  vmTier: () => string | undefined;
  /** The version the local server answers with; null when it does not answer. */
  serverVersion: () => Promise<string | null>;
  /** Runs a command to its end; a command that cannot start is a non-zero code. */
  run: (
    file: string,
    args: string[]
  ) => Promise<{ code: number; stdout: string }>;
  isShutdownRequested: () => boolean;
  /** A clock that never steps back or forward. */
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  log: (line: string) => void;
}

const sha256 = (data: string | Buffer): string =>
  createHash("sha256").update(data).digest("hex");

/** null when `path` does not exist; any other failure throws. */
async function ifPresent<T>(read: Promise<T>): Promise<T | null> {
  try {
    return await read;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

/** `BACKUP_TOOLKIT_VERSION=<n>` as one plain line; anything else is version 0. */
export function parseToolkitVersion(script: string | null): number {
  const m = /^BACKUP_TOOLKIT_VERSION=(0|[1-9]\d*)$/m.exec(script ?? "");
  return m ? Number(m[1]) : 0;
}

/**
 * The data folder the backup reads. backup.sh sources this env file first, so a
 * `HAPI_HOME` in it wins over the default. The file is read as text, never run: a line
 * that is not one plain assignment gives null, which matches no folder.
 */
export function parseBackupHapiHome(
  envText: string,
  home: string
): string | null {
  let value = "";
  for (const line of envText.split("\n")) {
    if (/^\s*#/.test(line) || !line.includes("HAPI_HOME")) continue;
    const m =
      /^\s*(?:export\s+)?HAPI_HOME=(?:"(\$HOME|\$\{HOME\})?([\w@%+=:,./ -]*)"|'([^']*)'|(~|\$HOME|\$\{HOME\})?([\w@%+=:,./-]*))\s*$/.exec(
        line
      );
    if (!m) return null;
    const rest = m[2] ?? m[3] ?? m[5];
    if (!(m[1] ?? m[4])) value = rest;
    else if (rest === "" || rest.startsWith("/")) value = home + rest;
    else return null;
  }
  if (value === "") return join(home, ".hapimatic-private");
  return isAbsolute(value) ? value : null;
}

/** Why this daemon must leave the VM's toolkit alone, or null when it may install. */
async function skipReason(d: ToolkitInstallDeps): Promise<string | null> {
  if (d.bundle.files.length === 0) return "this build carries no toolkit";
  if (OFF.has(d.env[KILL_SWITCH]?.trim().toLowerCase() ?? ""))
    return `switched off (${KILL_SWITCH})`;
  if (d.instanceKind !== "real") return "not a real instance";
  if (d.vmTier() === undefined) return "not a cloud VM";
  if (await ifPresent(stat(join(d.home, GATEWAY_ENV)))) return "a gateway host";
  const envText = await ifPresent(readFile(join(d.home, BACKUP_ENV), "utf8"));
  if (envText === null) return "backups are not set up on this VM";
  const backupHome = parseBackupHapiHome(envText, d.home);
  if (backupHome === null)
    return "the HAPI_HOME line in the backup's env file is not a plain one";
  const real = await ifPresent(realpath(backupHome));
  if (!real || real !== (await ifPresent(realpath(d.daemonHome))))
    return "the backup reads another instance's data folder";
  const installed = await installedVersion(d);
  return installed >= d.bundle.version
    ? `the VM's toolkit is at version ${installed}, this build carries ${d.bundle.version}`
    : null;
}

async function installedVersion(d: ToolkitInstallDeps): Promise<number> {
  return parseToolkitVersion(
    await ifPresent(readFile(join(d.home, VERSION_CARRIER), "utf8"))
  );
}

/** True only on a plain "not running": an answer that cannot be read is not one. */
async function backupIsIdle(d: ToolkitInstallDeps): Promise<boolean> {
  const args = "--user show -p ActiveState --value backup.service".split(" ");
  const { code, stdout } = await d.run("systemctl", args);
  return code === 0 && ["inactive", "failed"].includes(stdout.trim());
}

interface StagedFile extends BackupToolkitFile {
  path: string;
  temp: string;
  /** The sha256 of the file being replaced; null when there is none. */
  oldSha: string | null;
}

/** The files that differ from the VM's own, `backup.sh` last. Reads only. */
async function changedFiles(d: ToolkitInstallDeps): Promise<StagedFile[]> {
  const { bundle } = d;
  const carrier = bundle.files.find(f => f.target === VERSION_CARRIER);
  if (!carrier || parseToolkitVersion(carrier.content) !== bundle.version)
    throw new Error(
      `the bundle's backup.sh does not carry version ${bundle.version}`
    );
  const changed: StagedFile[] = [];
  for (const f of [...bundle.files.filter(f => f !== carrier), carrier]) {
    const path = join(d.home, f.target);
    const old = await ifPresent(readFile(path));
    const oldSha = old && sha256(old);
    if (oldSha === f.sha256 && ((await stat(path)).mode & 0o777) === f.mode)
      continue;
    const temp = join(dirname(path), `.${basename(path)}.hapi-toolkit`);
    changed.push({ ...f, path, temp, oldSha });
  }
  return changed;
}

/** Write `content` to a file of its own and make sure it is on the disk. */
async function writeNew(path: string, content: string): Promise<void> {
  await rm(path, { force: true }); // one an earlier start left behind
  const handle = await open(path, "wx");
  try {
    await handle.writeFile(content);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function stage(d: ToolkitInstallDeps, f: StagedFile): Promise<void> {
  await mkdir(dirname(f.path), { recursive: true });
  await writeNew(f.temp, f.content);
  await chmod(f.temp, f.mode);
  if (sha256(await readFile(f.temp)) !== f.sha256)
    throw new Error(`${f.source} as written does not match its sha256`);
  if (f.source.endsWith(".sh") && (await d.run("bash", ["-n", f.temp])).code)
    throw new Error(`${f.source} does not parse (bash -n)`);
}

/** target → sha256 as the last install recorded them; empty when there is no record. */
async function recordedFiles(
  d: ToolkitInstallDeps
): Promise<Record<string, unknown>> {
  try {
    const text = await readFile(join(d.home, RECORD), "utf8");
    return JSON.parse(text)?.files ?? {};
  } catch {
    return {}; // absent or unreadable: then every replaced file is kept
  }
}

/** Put staged files in place, each one that no recorded install wrote copied aside first. */
async function putInPlace(
  d: ToolkitInstallDeps,
  files: StagedFile[],
  recorded: Record<string, unknown>,
  stamp: string
): Promise<void> {
  for (const f of files) {
    if (f.oldSha === null || f.oldSha === f.sha256) continue;
    if (f.oldSha === recorded[f.target]) continue;
    const copy = join(d.home, STATE_DIR, "replaced", stamp, f.target);
    await mkdir(dirname(copy), { recursive: true });
    await copyFile(f.path, copy);
  }
  for (const f of files) await rename(f.temp, f.path);
}

async function writeRecord(
  d: ToolkitInstallDeps,
  installedAt: string
): Promise<void> {
  const { version, files } = d.bundle;
  const sums = Object.fromEntries(files.map(f => [f.target, f.sha256]));
  const record = { version, build: d.build, installedAt, files: sums };
  const path = join(d.home, RECORD);
  await mkdir(dirname(path), { recursive: true });
  await writeNew(`${path}.hapi-toolkit`, JSON.stringify(record, null, 2));
  await rename(`${path}.hapi-toolkit`, path);
}

const isUnit = (f: BackupToolkitFile): boolean => f.target.startsWith(UNIT_DIR);

/** One attempt. False: a backup began, or the daemon is stopping; look again later. */
async function replaceFiles(d: ToolkitInstallDeps): Promise<boolean> {
  const mustWait = async (): Promise<boolean> =>
    d.isShutdownRequested() || !(await backupIsIdle(d));
  const files = await changedFiles(d);
  const recorded = await recordedFiles(d);
  try {
    for (const f of files) await stage(d, f);
    if (await mustWait()) return false;
    const at = new Date().toISOString();
    const stamp = at.replace(/[-:]|\.\d+/g, "");
    // The units and their reload first: a reload draws the timer's random delay again, so
    // it can start the backup, and that run must find a script and lists of one version.
    await putInPlace(d, files.filter(isUnit), recorded, stamp);
    await reloadIfUnitChanged(d, files, recorded);
    if (await mustWait()) return false;
    await putInPlace(
      d,
      files.filter(f => !isUnit(f)),
      recorded,
      stamp
    );
    await writeRecord(d, at).catch(err =>
      d.log(`installed, but the record was not written: ${String(err)}`)
    );
    return true;
  } finally {
    for (const f of files) await rm(f.temp, { force: true });
  }
}

/**
 * A replaced unit is on disk but not in effect until systemd reads it again. The record
 * counts too, because only a finished install writes it: when a reload failed or the daemon
 * stopped before it, the units already match at the next start and only the record says so.
 */
async function reloadIfUnitChanged(
  d: ToolkitInstallDeps,
  files: StagedFile[],
  recorded: Record<string, unknown>
): Promise<void> {
  const units = d.bundle.files.filter(isUnit);
  const inEffect = units.every(f => recorded[f.target] === f.sha256);
  if (inEffect && !files.some(isUnit)) return;
  if ((await d.run("systemctl", ["--user", "daemon-reload"])).code)
    throw new Error("systemctl --user daemon-reload failed");
}

async function waitAndInstall(
  d: ToolkitInstallDeps
): Promise<ToolkitInstallResult> {
  const giveUpAt = d.now() + GIVE_UP_AFTER_MS;
  let matchedSince: number | null = null;
  for (;;) {
    // Asked again at every look: the VM can change while this waits.
    const reason = await skipReason(d);
    if (reason) return { kind: "skipped", reason };
    if (d.isShutdownRequested())
      return { kind: "skipped", reason: "the daemon is stopping" };

    matchedSince =
      (await d.serverVersion()) === d.build ? (matchedSince ?? d.now()) : null;
    const settled =
      matchedSince !== null && d.now() - matchedSince >= SERVER_SETTLE_MS;
    if (settled && (await backupIsIdle(d))) {
      const from = await installedVersion(d);
      if (await replaceFiles(d))
        return { kind: "installed", from, version: d.bundle.version };
    }
    if (d.now() >= giveUpAt) {
      const what = settled
        ? "a backup was running"
        : `the server did not stay on ${d.build}`;
      return { kind: "gave-up", reason: `${what}; the next start tries again` };
    }
    await d.sleep(POLL_MS);
  }
}

/** Install the toolkit when this VM needs it. Never throws. */
export async function installBackupToolkit(
  d: ToolkitInstallDeps
): Promise<ToolkitInstallResult> {
  try {
    const result = await waitAndInstall(d);
    d.log(
      result.kind === "installed"
        ? `installed version ${result.version} (was ${result.from})`
        : `${result.kind}: ${result.reason}`
    );
    return result;
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    d.log(`failed: ${reason}`);
    return { kind: "failed", reason };
  }
}

/** Generous: a VM whose disk has stalled must not read as a failed install. */
const COMMAND_TIMEOUT_MS = 60_000;

async function readServerVersion(): Promise<string | null> {
  try {
    const res = await fetch(`${configuration.serverUrl}/api/version`, {
      signal: AbortSignal.timeout(5_000),
    });
    if (!res.ok) return null;
    return ((await res.json()) as { version?: string }).version ?? null;
  } catch {
    return null;
  }
}

type DaemonState = Pick<DaemonContext, "instanceKind" | "isShutdownRequested">;

/** The real thing behind every seam. Its timers never keep the process alive. */
export function daemonDeps(ctx: DaemonState): ToolkitInstallDeps {
  return {
    bundle: BACKUP_TOOLKIT_BUNDLE,
    build: CLI_VERSION,
    home: homedir(),
    env: process.env,
    instanceKind: ctx.instanceKind?.kind,
    daemonHome: configuration.happyHomeDir,
    vmTier: () => readVmTier(),
    serverVersion: readServerVersion,
    run: (file, args) =>
      new Promise(resolve =>
        execFile(file, args, { timeout: COMMAND_TIMEOUT_MS }, (err, stdout) =>
          resolve({ code: err ? 1 : 0, stdout })
        )
      ),
    isShutdownRequested: () => ctx.isShutdownRequested(),
    now: () => performance.now(),
    sleep: ms => new Promise(resolve => setTimeout(resolve, ms).unref()),
    log: line => logger.info(`[backup-toolkit] ${line}`),
  };
}

/** The daemon's one call (`run.ts`), after its maintenance loops start. Returns at once. */
export function startBackupToolkitInstall(ctx: DaemonState): void {
  void installBackupToolkit(daemonDeps(ctx)).then(result => {
    if (result.kind === "failed" || result.kind === "gave-up")
      logger.reportError({
        message: `[backup-toolkit] ${result.kind}: ${result.reason}`,
        category: "daemon-backup-toolkit",
        severity: "warn",
      });
  });
}
