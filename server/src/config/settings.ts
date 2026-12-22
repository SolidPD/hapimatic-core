// SPDX-License-Identifier: AGPL-3.0-only
import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import type { StoredApiKey } from "@hapi/protocol/schemas";
import type { CompactAtStored } from "@hapi/protocol";
import { describeErrorKind } from "../utils/errorKind";

export interface Settings {
  machineId?: string;
  machineIdConfirmedByServer?: boolean;
  daemonAutoStartWhenRunningHappy?: boolean;
  cliApiToken?: string;
  /** Issue #5444: the monitoring sweep's read-only credential (`hhr_…`). Minted
   *  and verified by `config/healthReadToken.ts`; accepted only on the
   *  health-read routes; never logged, never returned over HTTP. */
  healthReadToken?: string;
  /** Issue #1955: node-local provider API keys (the secrets-vault store). Holds
   *  plaintext secrets at rest — settings.json is written 0600 (see writeSettings).
   *  Returned only as RedactedApiKey over the HTTP API (never the raw `key`).
   *  Both Settings interfaces (server + CLI) round-trip this field. */
  apiKeys?: StoredApiKey[];
  // #1805: user-settable spawn-concurrency cap. The SERVER is the sole writer
  // of this key (via config/maxConcurrency.ts); the daemon reads it at the
  // spawn gate. Separate interface from the CLI's, but the JSON round-trips
  // because neither side strips unknown keys (KD-2).
  maxConcurrentSessions?: number;
  /**
   * Issue #6570: the node's "compact at" percentage for every Claude session it
   * starts. The SERVER is the sole writer (`config/compactAtConfig.ts`: the boot
   * seed and the preference PUT); the session wrapper only reads it. Validated by
   * `CompactAtStoredSchema` in `@hapi/protocol`, which decides the effective value.
   */
  compactAt?: CompactAtStored;
  vapidKeys?: {
    publicKey: string;
    privateKey: string;
  };
  /**
   * Issue #2341 (Config Porter epic #2339, Sub B): the instance-held age keypair
   * used to encrypt secret-bearing porter-manifest fields TO this instance.
   *
   * `identity` is the age SECRET key (`AGE-SECRET-KEY-1…`). It is written at rest
   * in settings.json (0600 — see writeSettings) and MUST NEVER leave the process:
   * `server/src/config/porterAgeKeys.ts` is the only module that reads it, it is
   * never returned over the HTTP API, and it is never logged. Only `recipient`
   * (the public `age1…` key) is published, via `GET /api/porter/recipient`.
   *
   * ⚠️ Custody is INVERTED relative to the provisioning backup keypair: the
   * provisioning identity is user-held OFF the host, while this identity is
   * instance-held. The two must never be conflated — see
   * `docs/internal/architecture/cloud-provisioning.md` (§ two age keypairs) and
   * `docs/internal/architecture/config-porter-encryption.md`.
   */
  porterAgeKeys?: {
    recipient: string;
    identity: string;
  };
  /**
   * Issue #2507: the reveal MARKER for the per-VM backup age identity (cloud-VM
   * custody). ⚠️ Unlike `porterAgeKeys`, this NEVER stores the secret identity —
   * only whether it has been revealed-and-acknowledged, plus the PUBLIC recipient.
   *
   * The transient secret identity lives at `~/.config/hapimatic/age-identity.pending.txt`
   * (0600), is served to the authenticated user exactly once, and is shredded from
   * the VM on acknowledgement (`server/src/config/backupAgeIdentity.ts`). It is kept
   * out of settings.json because that file is a long-lived config store, and the key
   * must leave the VM entirely once acknowledged. No backup holds it: `backup-exclude.list`
   * leaves it out (#6246, Matt's ruling Q1), because every backup is encrypted to it.
   *
   * ⚠️ Custody is INVERTED relative to `porterAgeKeys`: the porter identity is
   * instance-held and never leaves the process; this backup identity is user-held
   * and must ESCAPE the VM (it is the sole means of decrypting the user's off-VM
   * backups after the VM is lost + re-provisioned — the one-time reveal IS that
   * escape mechanism). The two keypairs must never be conflated — see
   * `docs/internal/architecture/cloud-provisioning.md` (§ two age keypairs).
   */
  backupAgeIdentity?: {
    revealed: boolean;
    recipient?: string;
  };
  // Server configuration (persisted from environment variables)
  telegramBotToken?: string;
  /** Issue #1003: Google SSO handoff-token shared secret (HS256). */
  googleHandoffSecret?: string;
  webappPort?: number;
  webappUrl?: string;
  corsOrigins?: string[];
  /** Issue #4371: in-app support escalation (non-credential values only — the
   *  channel credentials stay in env). See `resolveSupportChannel`. */
  supportEscalation?: {
    hoursText?: string;
    issueUrl?: string;
    telegramChatId?: string;
    channel?: string;
  };
  /** Federation configuration for distributed cluster */
  federation?: {
    enabled?: boolean;
    role?: "hub" | "node" | "peer";
    nodeId?: string;
    nodeLabel?: string;
    nodes?: Array<{ id: string; label: string; url: string }>;
    pollIntervalMs?: number;
    apiToken?: string;
    selfUrl?: string;
    seedPeers?: string[];
    announceIntervalMs?: number;
    /** Absolute path to vanilla Claude CLI on this node (issue #933) */
    claudePath?: string;
    /** Per-node opt-out for the turn-ledger mirror pull loop (issue #4614). */
    turnMirrorDisabled?: boolean;
    /** This node's user-facing web address, which peers' node switchers open
     *  (issue #6123). Env `FEDERATION_WEB_URL` overrides it. */
    webUrl?: string;
  };
  /**
   * Prompt-cache keep-alive (issue #6169); see `server/src/cacheKeepalive/config.ts`.
   * Every field is optional; ranges are `CACHE_KEEPALIVE_RANGES` in `@hapi/protocol`.
   */
  cacheKeepalive?: {
    enabled?: boolean;
    contextThresholdTokens?: number;
    intervalMinutes?: number;
    deadlineMinutes?: number;
    capHours?: number;
    typingQuietMinutes?: number;
  };
  /**
   * Issue #6779: `owner` true keeps the billing-category list on this node,
   * false reads it through from the owner; unset applies the rule (no
   * federation, or the hub). See `server/src/config/billingCategoriesConfig.ts`.
   */
  billingCategories?: {
    owner?: boolean;
  };
  /** Throughput telemetry (issue #6164); see `server/src/throughput/config.ts`. */
  throughput?: {
    disabled?: boolean;
    factsEnabled?: boolean;
    fleetJobs?: boolean;
    github?: {
      /** `owner/repo[:ciWorkflow[:trunk]]`, or an object. */
      repos?: Array<
        | string
        | {
            repo: string;
            ciWorkflow?: string | null;
            trunkBranch?: string | null;
          }
      >;
      backfillDays?: number;
      intervalMinutes?: number;
      dangerPaths?: string[];
    };
    digest?: { cron?: string; timezone?: string };
    pricing?: { defaultModel?: string };
    labels?: {
      checkpoints?: Array<{ stage: string; suffix: string }>;
      lanePattern?: string;
      points?: Record<string, number>;
    };
  };
  /**
   * The live record keeper (issue #5975); see `server/src/recordKeeper/config.ts`.
   * Node-local by design: never add it to `FEDERATION_SETTING_KEYS`, so it is
   * enabled on exactly one node. No list and no board has a default value in code
   * (`enabled` defaults to off, and a board's status field, done value and page cap to
   * `Status`, `Done` and 100, in config.ts): the lists and the board mapping come from
   * the operator at release time.
   */
  recordKeeper?: {
    enabled?: boolean;
    /**
     * The first gate (#5975 R2-0): the projects whose sessions may ever be published, each
     * `host/owner/repo` (a session's own git origin). Absent (`allow-list-unset`), invalid
     * (`allow-list-invalid`) or `[]`: nothing is eligible.
     */
    allowProjects?: string[];
    /** Absent: publish nothing (`deny-list-unset`). `[]`: no exclusions. */
    denyPathPatterns?: string[];
    boards?: Array<{
      /** A session id or tag. */
      session: string;
      owner: string;
      number: number;
      statusField?: string;
      doneValue?: string;
      maxPages?: number;
    }>;
  };
  /**
   * The harness model gate (issue #6546); see
   * `server/src/harness/modelGateConfig.ts`. Read again within 5 seconds, no
   * restart. `enabled: false` stops every refusal and every probe;
   * `refuseUnverified: false` lets a model start that this node could not verify.
   */
  harnessModelGate?: {
    enabled?: boolean;
    refuseUnverified?: boolean;
  };
}

export function getSettingsFile(dataDir: string): string {
  return join(dataDir, "settings.json");
}

/**
 * Read settings from file, preserving all existing fields.
 * Returns null if file exists but cannot be parsed (to avoid data loss).
 */
export async function readSettings(
  settingsFile: string
): Promise<Settings | null> {
  if (!existsSync(settingsFile)) {
    return {};
  }
  try {
    const content = await readFile(settingsFile, "utf8");
    return JSON.parse(content);
  } catch (error) {
    // Return null to signal a read or parse error - caller should not overwrite.
    // #4168 (folded into #4056, R4): log the path and the error kind only. A
    // JSON.parse message can quote the file (Bun echoes an unquoted identifier
    // in full), and this file holds tokens and provider keys.
    console.error(
      `[WARN] Failed to read or parse ${settingsFile} (${describeErrorKind(error)})`
    );
    return null;
  }
}

export async function readSettingsOrThrow(
  settingsFile: string
): Promise<Settings> {
  const settings = await readSettings(settingsFile);
  if (settings === null) {
    throw new Error(
      `Cannot read ${settingsFile}. Please fix or remove the file and restart.`
    );
  }
  return settings;
}

/**
 * Write settings to file atomically (temp file + rename)
 */
export async function writeSettings(
  settingsFile: string,
  settings: Settings
): Promise<void> {
  const dir = dirname(settingsFile);
  if (!existsSync(dir)) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
  }

  // #2623 (PM-authorized in-path fix): a UNIQUE per-write temp filename, matching
  // the codebase's atomic-write convention (accountService/accountStore/
  // mcpConfigStore all use `${path}.tmp.${pid}.${randomUUID()}`). The prior FIXED
  // `settingsFile + ".tmp"` was a concurrent-write hazard: two near-simultaneous
  // writers — e.g. two preference PUTs handled by the SAME server process in one
  // tick — collided on the one temp path, interleaving their writes and producing
  // a TRUNCATED, invalid settings.json (readSettings then fails-to-null and every
  // preference silently fails-to-default). A unique suffix makes each writer's
  // temp independent so the atomic rename always lands a COMPLETE file; the only
  // residual under a race is a benign last-write-wins (accepted for these prefs).
  // pid/timestamp alone are NOT unique enough — same process + same-ms writes
  // would still collide — hence the randomUUID.
  const tmpFile = `${settingsFile}.tmp.${process.pid}.${randomUUID()}`;
  // Issue #1955: settings.json holds provider secrets (apiKeys[], openRouterApiKey,
  // cliApiToken) — write owner-only. The 0600 mode set on the temp file is
  // preserved by rename; the chmod after is umask-defense (mirrors the CLI
  // writer at cli/src/persistence.ts). Closes a latent perms-downgrade where the
  // server's prior mode-less write reset the 0600 the CLI had set.
  await writeFile(tmpFile, JSON.stringify(settings, null, 2), { mode: 0o600 });
  await rename(tmpFile, settingsFile);
  await chmod(settingsFile, 0o600).catch(() => {});
}

/** The fixed refusal text: {@link SettingsUnreadableError}'s message and the 500 body routes return. */
export const SETTINGS_UNREADABLE_MESSAGE =
  "Settings file is unreadable; refusing to overwrite";

/**
 * Thrown by {@link updateSettings} when `settings.json` exists but cannot be read
 * or parsed (issue #4463 Task 1, the contract #4056 Task 1 specifies). The message
 * is FIXED and built from nothing but the constant text: a JSON parse message can
 * quote file content, and this file holds provider keys and tokens (#4168, #4056 R4).
 * The path rides `settingsFile` for the caller's log line; HTTP bodies stay generic.
 */
export class SettingsUnreadableError extends Error {
  readonly settingsFile: string;

  constructor(settingsFile: string) {
    super(SETTINGS_UNREADABLE_MESSAGE);
    this.name = "SettingsUnreadableError";
    this.settingsFile = settingsFile;
  }
}

/** Per-file tail of the in-process write chain (see {@link updateSettings}). */
const settingsWriteChains = new Map<string, Promise<unknown>>();

/**
 * The one sanctioned read-modify-write of `settings.json` (issue #4463 Task 1;
 * #4056 Task 1 specifies the same helper and #4365 later puts the CLI's
 * cross-process lock inside it).
 *
 * - A missing file reads as `{}`; an unreadable or non-object file throws
 *   {@link SettingsUnreadableError} and writes nothing.
 * - Calls are serialized per file through an in-process promise chain (the
 *   `settingsSyncService.ts` idiom), so two writers never interleave a stale read
 *   with a newer write — the #4463 X5 lost-update class.
 * - `mutate` MUST be synchronous and free of I/O: the chain is held for its whole
 *   run. Network probes and account-store writes happen before or after the call.
 * - When `mutate` returns `current` itself (an unchanged copy — "not found",
 *   "duplicate"), nothing is written, so a refusal leaves the file byte-identical.
 *
 * Resolves to the settings now on disk.
 */
export function updateSettings(
  settingsFile: string,
  mutate: (current: Settings) => Settings
): Promise<Settings> {
  const previous = settingsWriteChains.get(settingsFile) ?? Promise.resolve();
  const run = previous
    .catch(() => {
      // A failed earlier write must not block the ones queued behind it.
    })
    .then(async () => {
      const current = await readSettings(settingsFile);
      if (
        current === null ||
        typeof current !== "object" ||
        Array.isArray(current)
      ) {
        throw new SettingsUnreadableError(settingsFile);
      }
      const next = mutate(current);
      if (next === current) return current;
      await writeSettings(settingsFile, next);
      return next;
    });
  settingsWriteChains.set(settingsFile, run);
  // Drop the map entry once this call is the tail, so idle files hold no promise.
  void run
    .catch(() => {})
    .then(() => {
      if (settingsWriteChains.get(settingsFile) === run) {
        settingsWriteChains.delete(settingsFile);
      }
    });
  return run;
}

/**
 * {@link updateSettings} for a route handler (issue #6570 R13, ruling A1): resolves
 * to `null` when the file is unreadable (nothing written, so the caller answers 500
 * with {@link SETTINGS_UNREADABLE_MESSAGE}); every other error propagates. It
 * replaces the `(await readSettings(f)) ?? {}` + `writeSettings` pattern, which
 * turned an unreadable file into `{}` and wrote back one key, deleting
 * `cliApiToken`, `apiKeys` and the federation keys.
 */
export async function updateSettingsOrRefuse(
  settingsFile: string,
  mutate: (current: Settings & Record<string, unknown>) => Settings
): Promise<Settings | null> {
  try {
    return await updateSettings(settingsFile, current =>
      mutate(current as Settings & Record<string, unknown>)
    );
  } catch (error) {
    if (error instanceof SettingsUnreadableError) return null;
    throw error;
  }
}
