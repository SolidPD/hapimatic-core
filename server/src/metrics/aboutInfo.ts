// SPDX-License-Identifier: AGPL-3.0-only
/**
 * About-page host-info + harness-enumeration gatherer (issue #1984, epic #1981).
 *
 * Sibling of `systemHealth.ts` — same module shape (a single async `gather*`
 * composer over small defensive collectors, each of which try/catch-returns
 * `null`/`false` rather than throwing, so one failing collector degrades the
 * field instead of the whole endpoint — R7). Where `systemHealth` gathers LIVE
 * metrics (CPU/RAM/disk usage), this gathers STATIC host identity + the harness
 * enumeration for the Admin Drawer About page.
 *
 * The payload conforms to `AboutInfoSchema` (`@hapi/protocol`) — the B2↔B3
 * contract. Sensitive-field hazard (R4): the Tailscale tailnet OWNER identity
 * (`CurrentTailnet.Name`, an account email) is NEVER read.
 */
import * as os from "node:os";
import * as fs from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  HarnessInfoSchema,
  type AboutInfo,
  type HarnessInfo,
  type TailscaleInfo,
} from "@hapi/protocol";
import {
  rejectionLogger,
  resolveAgentBinary,
  type BinaryLookupDeps,
} from "@hapi/protocol/agentBinary";
import { getProcessClaudePath } from "../federation/capabilityDetector";
import {
  readBinaryIdentity,
  type BinaryIdentity,
} from "../harness/binaryIdentity";
import {
  INSTALLED_MAX_AGE_MS,
  RETRY_AFTER_FAILURE_MS,
} from "../harness/freshnessBounds";

const execFileAsync = promisify(execFile);

// Single-sourced from the schema enum so the gatherer can never emit a flavor
// the schema would reject. Mirrors `KNOWN_AGENTS`
// (`cli/src/utils/agentCapabilities.ts`) / `AgentFlavor` (`shared/src/modes.ts`).
const HARNESS_FLAVORS = HarnessInfoSchema.shape.flavor.options;
type HarnessFlavor = (typeof HARNESS_FLAVORS)[number];

// Bounds for the two external-command probes. 3000ms captures node-launched
// CLIs whose cold start runs ~2.2s (measured: `opencode --version` on a Pi 5 →
// 2.24s), and matches the tailscale bound so the endpoint's concurrent-probe
// worst case stays ~3s (probes run in parallel, and a version is cached per
// binary identity, so an unchanged binary is never probed twice inside its
// bound).
const HARNESS_VERSION_TIMEOUT_MS = 3000;
const TAILSCALE_TIMEOUT_MS = 3000;

/**
 * Harness versions are cached PER BINARY IDENTITY (#6549, R6), not for the
 * process lifetime: B2 polls `/api/about`, so an unchanged binary must not be
 * re-probed (up to 4 `--version` subprocesses per request), but an update
 * outside the page must show on the next call without a server restart. One
 * memo per flavor:
 *   - reused while the resolved binary's identity (`binaryIdentity.ts`) equals
 *     `identityKey` and the attempt is inside its window: `INSTALLED_MAX_AGE_MS`
 *     after a good probe, `RETRY_AFTER_FAILURE_MS` after a failed one (the
 *     window keys on `ok`, never on whether a version is kept);
 *   - a changed identity is re-probed on the next call;
 *   - a failed probe of an unchanged identity keeps the last good version.
 */
interface HarnessVersionMemo {
  identityKey: string;
  version: string | null;
  ok: boolean;
  attemptAt: number;
}

/** Attempt key of a resolved binary whose identity cannot be read (a failed
 *  attempt); a real key is a JSON array, so this never equals one. */
const NO_IDENTITY = "no-identity";

const harnessMemo = new Map<HarnessFlavor, HarnessVersionMemo>();
/** Probes in flight, keyed by flavor + identity key, so concurrent calls share
 *  one probe per flavor and identity. */
const harnessInFlight = new Map<string, Promise<string | null>>();
/** Flavors whose current failure episode already logged its warn. */
const harnessFailureWarned = new Set<HarnessFlavor>();

/** Runs `<absolute binary path> --version`; null on failure or timeout. */
type HarnessVersionRunner = (binaryPath: string) => Promise<string | null>;
type HarnessIdentityReader = (path: string) => BinaryIdentity | null;

/** Injected probe inputs (tests only); undefined → the real host. */
let harnessLookupDeps: BinaryLookupDeps | undefined;
let runHarnessVersion: HarnessVersionRunner = detectHarnessVersion;
let readHarnessIdentity: HarnessIdentityReader = p => readBinaryIdentity(p);
let harnessNow: () => number = () => Date.now();

function clearHarnessCache(): void {
  harnessMemo.clear();
  harnessInFlight.clear();
  harnessFailureWarned.clear();
}

/**
 * Test seam (#5216, #6549): resolve harnesses against injected inputs, read
 * their identity and record the version probe instead of spawning or statting,
 * so no test executes or stats a host binary. `null` restores the real probe.
 * Clears the cache.
 */
export function _setHarnessProbeForTests(
  probe: {
    lookupDeps?: BinaryLookupDeps;
    runVersion?: HarnessVersionRunner;
    readIdentity?: HarnessIdentityReader;
    now?: () => number;
  } | null
): void {
  harnessLookupDeps = probe?.lookupDeps;
  runHarnessVersion = probe?.runVersion ?? detectHarnessVersion;
  readHarnessIdentity = probe?.readIdentity ?? (p => readBinaryIdentity(p));
  harnessNow = probe?.now ?? (() => Date.now());
  clearHarnessCache();
}

/**
 * Friendly OS name: `PRETTY_NAME` from `/etc/os-release`, falling back to
 * `os.type()` on non-Linux or a read failure.
 */
function getOsName(): string {
  try {
    const content = fs.readFileSync("/etc/os-release", "utf-8");
    for (const line of content.split("\n")) {
      if (line.startsWith("PRETTY_NAME=")) {
        return line.slice("PRETTY_NAME=".length).replace(/^"|"$/g, "").trim();
      }
    }
  } catch {
    // /etc/os-release absent or unreadable — fall through to os.type().
  }
  return os.type();
}

/**
 * Device model from `/proc/device-tree/model` (Raspberry Pi + many ARM SBCs).
 * Strips the trailing NUL the device-tree node carries. `null` on non-Pi
 * hardware where the node is absent (R7).
 */
function getDeviceModel(): string | null {
  try {
    const raw = fs.readFileSync("/proc/device-tree/model", "utf-8");
    const cleaned = raw.replace(/\0/g, "").trim();
    return cleaned.length > 0 ? cleaned : null;
  } catch {
    return null;
  }
}

/**
 * Detect a single harness's version via a bounded `<path> --version` run of
 * the RESOLVED absolute path (#5216: a bare name would miss a binary found off
 * PATH). Captures the raw first non-empty stdout line (the four CLIs format
 * `--version` differently — capturing raw is robust; do NOT over-parse). `null`
 * on spawn failure or timeout (R7 / OR-2).
 *
 * #6549: `execFile` with SIGKILL at the timeout, so every probe settles at its
 * timeout. The earlier `Bun.spawn` + `new Response(stdout).text()` read stayed
 * pending while a grandchild of the tool held stdout (measured), even after
 * the direct child exited. The killed tool's own children are not reaped (they
 * survive as orphans); that is accepted, nothing waits on them.
 */
async function detectHarnessVersion(
  binaryPath: string
): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync(binaryPath, ["--version"], {
      timeout: HARNESS_VERSION_TIMEOUT_MS,
      killSignal: "SIGKILL",
    });
    const firstLine = String(stdout)
      .split("\n")
      .map(l => l.trim())
      .find(l => l.length > 0);
    return firstLine ?? null;
  } catch {
    return null;
  }
}

/** One probe per flavor and identity at a time (concurrent callers share it). */
function probeVersion(
  flavor: HarnessFlavor,
  identityKey: string,
  path: string
): Promise<string | null> {
  const key = `${flavor}\u0000${identityKey}`;
  const existing = harnessInFlight.get(key);
  if (existing) return existing;
  const run = runHarnessVersion(path)
    .catch(() => null)
    .finally(() => {
      if (harnessInFlight.get(key) === run) harnessInFlight.delete(key);
    });
  harnessInFlight.set(key, run);
  return run;
}

/** One warn per flavor per failure episode (#6549 R6). */
function warnProbeFailure(flavor: HarnessFlavor, kept: string | null): void {
  if (harnessFailureWarned.has(flavor)) return;
  harnessFailureWarned.add(flavor);
  console.warn(
    `[about] ${flavor} --version probe failed; ${
      kept === null ? "no version kept" : `keeping ${kept}`
    }; retrying after ${RETRY_AFTER_FAILURE_MS / 60_000} min`
  );
}

/** The version of one resolved, available flavor, through the memo. */
async function harnessVersion(
  flavor: HarnessFlavor,
  path: string
): Promise<string | null> {
  const now = harnessNow();
  const identityKey = readHarnessIdentity(path)?.key ?? NO_IDENTITY;
  const memo = harnessMemo.get(flavor);
  if (
    memo &&
    memo.identityKey === identityKey &&
    now - memo.attemptAt <
      (memo.ok ? INSTALLED_MAX_AGE_MS : RETRY_AFTER_FAILURE_MS)
  ) {
    return memo.version;
  }
  if (identityKey === NO_IDENTITY) {
    // An unreadable identity is a failed attempt, held for the retry window;
    // there is no identity to vouch for a kept version.
    harnessMemo.set(flavor, {
      identityKey,
      version: null,
      ok: false,
      attemptAt: now,
    });
    warnProbeFailure(flavor, null);
    return null;
  }
  const version = await probeVersion(flavor, identityKey, path);
  const afterKey = readHarnessIdentity(path)?.key ?? NO_IDENTITY;
  if (afterKey !== identityKey) {
    // The binary changed during the probe: memoize nothing; the next call
    // probes the new identity.
    return version;
  }
  const attemptAt = harnessNow();
  if (version !== null) {
    harnessMemo.set(flavor, { identityKey, version, ok: true, attemptAt });
    harnessFailureWarned.delete(flavor);
    return version;
  }
  // A failed probe of an unchanged binary keeps its last good version.
  const kept = memo && memo.identityKey === identityKey ? memo.version : null;
  harnessMemo.set(flavor, {
    identityKey,
    version: kept,
    ok: false,
    attemptAt,
  });
  warnProbeFailure(flavor, kept);
  return kept;
}

/**
 * Enumerate the launchable harnesses (agent flavors) with availability +
 * detected version. Availability comes from the shared resolver the launcher
 * and the capability detectors use (`resolveAgentBinary`, #5216; no spawn),
 * with the node's federation `claudePath` for claude as the federation
 * detector passes it, so the About page agrees with what this node
 * advertises. A version probe runs only for an available flavor, through its
 * resolved path, and only when that binary's identity changed or its memo
 * expired (#6549). All flavors are handled concurrently.
 */
async function gatherHarnesses(): Promise<HarnessInfo[]> {
  return Promise.all(
    HARNESS_FLAVORS.map(async (flavor): Promise<HarnessInfo> => {
      const resolution = resolveAgentBinary(flavor, {
        ...harnessLookupDeps,
        configuredPath: flavor === "claude" ? getProcessClaudePath() : null,
        onRejected: rejectionLogger(flavor, message => console.warn(message)),
      });
      if (!resolution) {
        harnessMemo.delete(flavor);
        harnessFailureWarned.delete(flavor);
        return { flavor, available: false, version: null };
      }
      const version = await harnessVersion(flavor, resolution.path);
      return { flavor, available: true, version };
    })
  );
}

/**
 * Non-sensitive Tailscale identity via `tailscale status --json`. Reads ONLY
 * `Self.DNSName` (MagicDNS hostname), the top-level `MagicDNSSuffix`, and the
 * first IPv4 in `Self.TailscaleIPs`. NEVER reads `CurrentTailnet.Name` (the
 * tailnet owner's email — R4). `null` when tailscale is absent / not running
 * / output unparseable (R7 / OR-4).
 */
export async function gatherTailscale(): Promise<TailscaleInfo> {
  try {
    const proc = Bun.spawn(["tailscale", "status", "--json"], {
      stdout: "pipe",
      stderr: "ignore",
      timeout: TAILSCALE_TIMEOUT_MS,
      killSignal: "SIGKILL",
    });
    const output = await new Response(proc.stdout).text();
    await proc.exited;
    const parsed = JSON.parse(output) as {
      Self?: { DNSName?: unknown; TailscaleIPs?: unknown };
      MagicDNSSuffix?: unknown;
    };
    const self = parsed.Self ?? {};

    const hostname =
      typeof self.DNSName === "string"
        ? self.DNSName.replace(/\.$/, "") || null
        : null;
    const tailnetSuffix =
      typeof parsed.MagicDNSSuffix === "string" ? parsed.MagicDNSSuffix : null;
    const ips = Array.isArray(self.TailscaleIPs) ? self.TailscaleIPs : [];
    const ipv4 =
      ips.find(
        (ip): ip is string => typeof ip === "string" && ip.includes(".")
      ) ?? null;

    return { hostname, tailnetSuffix, ipv4 };
  } catch {
    return null;
  }
}

/**
 * Compose the full About payload. Static host facts are synchronous; the two
 * external-command groups (harnesses, tailscale) run concurrently. A single
 * failing collector degrades to `null`/`false` — never throws (R7).
 *
 * `opts.backupKeyEligible` (#3119) is the only externally-supplied input — the
 * caller (the local `/about` route) threads in `configuration.googleOAuthEnabled`
 * so this stays a PURE function (no env/config read, no side effects at request
 * time). Defaults to `false`, so the bare federation call site
 * (`routes/federation/infrastructure.ts`, ruling D3(A)) compiles unchanged and a
 * proxied remote About reports `false`.
 */
export async function gatherAboutInfo(opts?: {
  backupKeyEligible?: boolean;
}): Promise<AboutInfo> {
  const [harnesses, tailscale] = await Promise.all([
    gatherHarnesses(),
    gatherTailscale(),
  ]);

  return {
    os: {
      name: getOsName(),
      kernel: os.release(),
      arch: os.arch(),
    },
    hardware: {
      deviceModel: getDeviceModel(),
      cpuCores: os.cpus().length,
      totalRamBytes: os.totalmem(),
    },
    uptime: {
      serverProcessSec: Math.floor(process.uptime()),
      systemSec: Math.floor(os.uptime()),
    },
    tailscale,
    harnesses,
    timestamp: Date.now(),
    // No build stamp exposes a git SHA (version.generated.ts carries only
    // VERSION + VERSION_TIMESTAMP) and we NEVER spawn git at request time (R7);
    // `null` closes #1983 O4 (B2 renders "—").
    commit: null,
    // #3119: gateway-managed cloud VM ⇒ backup-key custody eligible. Threaded
    // in by the local /about route from configuration.googleOAuthEnabled;
    // defaults false (physical node / bare federation call).
    backupKeyEligible: opts?.backupKeyEligible ?? false,
  };
}

/**
 * Reset the harness cache (the per-identity memo and the in-flight probes).
 * Exported for tests only — runtime callers never need it: a changed binary is
 * re-probed through its identity (#6549).
 */
export function _resetHarnessCache(): void {
  clearHarnessCache();
}
