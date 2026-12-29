// SPDX-License-Identifier: AGPL-3.0-only
import { forceRefreshDaemonAccount } from "@/daemon/controlClient";
import type { ForceRefreshReport } from "@/modules/common/rpcTypes";
import {
  sweepLegacyConfigDirs,
  type LegacySweepResult,
} from "@/accounts/legacyConfigDirMigration";
import { configuration } from "@/configuration";
import { accountStore } from "@/accounts/accountStore";
import {
  assessChainIndependenceDetailed,
  ownerAccessToken,
  readLocalChainFacts,
  remoteChainFromAggregatorBody,
  type ChainAssessment,
  type RemoteBindingMode,
} from "@/accounts/remoteChainIndependence";
import {
  collectRemoteBindings,
  resolveLiveFreshnessWindowMs,
  UNKNOWN_HOLDER_NODE,
  type RemoteBindingInput,
} from "@/daemon/sessionLiveness";
import { parseSignInAgesFlags, runSignInAges } from "./accountsSignInAges";
import { nodeAccountFoldersOffLimits } from "@/utils/testInstanceProcess";
import { authenticateCli } from "./cliAuth";
import type { CommandDefinition } from "./types";

/** Canonical UUID format — mirrors accountStore's UUID_REGEX (path-safety parity). */
const UUID_REGEX =
  /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

interface ParsedFlags {
  json: boolean;
}

function parseFlags(args: string[]): ParsedFlags {
  return { json: args.includes("--json") || args.includes("-j") };
}

function printHelp(isError: boolean): number {
  const out = isError ? console.error : console.log;
  out("Usage:");
  out("  hapi accounts force-refresh <account-uuid> [--json]");
  out("  hapi accounts chain-probe <account-uuid> [--json]");
  out("  hapi accounts sign-in-ages [--dead] [--json]");
  out(
    "  hapi accounts migrate-config-dirs [--dry-run] [--delete-legacy] [--json]"
  );
  out("");
  out("Subcommands:");
  out(
    "  force-refresh <uuid>      Force one immediate OAuth token refresh for the"
  );
  out(
    "                            account and assert the full refresh → restart chain"
  );
  out(
    "                            (refuses an account a session of another Hapimatic"
  );
  out("                            instance on this machine is using: exit 3)");
  out("  chain-probe <uuid>        Read-only: each node's refresh-token chain");
  out(
    "                            fingerprint (a hash) + independence verdict (#3784)"
  );
  out(
    "  sign-in-ages              Read-only: every node's Anthropic sign-ins, their age"
  );
  out(
    "                            in days, and when a dead one stopped refreshing (#6801)"
  );
  out(
    "  migrate-config-dirs       Migrate legacy per-instance isolated account dirs"
  );
  out(
    "                            into the machine-global SHARED dir (#1643). Lazy"
  );
  out(
    "                            per-spawn migration also runs automatically; this"
  );
  out(
    "                            sweeps ALL store accounts at once and reports the"
  );
  out(
    "                            glob-retirement gate (legacy-remaining count)."
  );
  out("");
  out("Flags:");
  out(
    "  --json, -j                Emit a machine-readable JSON result (for CI)"
  );
  out(
    "  --dead                    (sign-in-ages) only logins that stopped refreshing"
  );
  out(
    "  --dry-run, -n             (migrate-config-dirs) report would-migrate without writing"
  );
  out(
    "  --delete-legacy           (migrate-config-dirs) delete legacy dirs AFTER a"
  );
  out(
    "                            successful migrate. Run ONLY after ALL instances are"
  );
  out(
    "                            upgraded — deleting a sibling's in-use legacy dir"
  );
  out("                            mid-rolling-deployment is unsafe (OR-2).");
  return isError ? 2 : 0;
}

const STATUS_ICON: Record<string, string> = {
  pass: "✓",
  fail: "✗",
  skipped: "⊘",
};

const OVERALL_LABEL: Record<string, string> = {
  pass: "✅ PASS",
  fail: "❌ FAIL",
  "not-found": "❓ NOT FOUND",
  // #6847: refused before any OAuth call; the guard step's detail names why.
  skipped: "⏭️ SKIPPED (another instance's session uses this account)",
};

function printReportHuman(report: ForceRefreshReport): void {
  console.log("");
  console.log(`Force-refresh: ${report.accountUuid}`);
  if (report.emailAddress) {
    console.log(`Account:       ${report.emailAddress}`);
  }
  console.log(
    `Overall:       ${OVERALL_LABEL[report.overall] ?? report.overall}`
  );
  console.log(`Duration:      ${report.durationMs}ms`);
  console.log("");
  console.log("Steps:");
  for (const step of report.steps) {
    const icon = STATUS_ICON[step.status] ?? "?";
    console.log(`  ${icon} ${step.name}`);
    if (step.detail) {
      console.log(`      ${step.detail}`);
    }
  }
  if (report.warnings.length > 0) {
    console.log("");
    console.log("⚠️  Warnings:");
    for (const w of report.warnings) {
      console.log(`  - ${w}`);
    }
  }
  console.log("");
}

/**
 * Map the report's overall verdict to a process exit code. Issue #6847: a
 * refusal by the sibling-instance guard exits 3, apart from pass (0), fail (1)
 * and a usage error (2): exit 0 must keep meaning "rotated and verified", and a
 * refusal is not a failure of the refresh chain.
 */
export function exitCodeForReport(report: ForceRefreshReport): number {
  if (report.overall === "pass") return 0;
  if (report.overall === "skipped") return 3;
  return 1;
}

async function runForceRefresh(
  uuid: string | undefined,
  flags: ParsedFlags
): Promise<number> {
  if (!uuid) {
    console.error("Error: missing <account-uuid>.");
    console.error("Usage: hapi accounts force-refresh <account-uuid> [--json]");
    return 2;
  }
  if (!UUID_REGEX.test(uuid)) {
    console.error(`Error: '${uuid}' is not a canonical UUID.`);
    return 2;
  }

  const result = await forceRefreshDaemonAccount(uuid);

  // daemonPost returns `{ error }` when no daemon is running / reachable (R7).
  if (typeof result.error === "string") {
    console.error("Error: could not reach the Hapimatic daemon.");
    console.error(`  ${result.error}`);
    console.error("");
    console.error(
      "The force-refresh harness runs INSIDE the daemon (it drives the live"
    );
    console.error(
      "TokenRefreshService + restartBoundSessions). Start the daemon, then retry:"
    );
    console.error("  hapi daemon start");
    console.error(
      "  (or `scripts/hapi-worktree.sh start` for a worktree instance)"
    );
    return 1;
  }

  const report = result as unknown as ForceRefreshReport;
  if (flags.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    printReportHuman(report);
  }
  return exitCodeForReport(report);
}

export function printSweepHuman(result: LegacySweepResult): void {
  console.log("");
  console.log(
    `Migrate config dirs → machine-global SHARED (#1643)${result.dryRun ? " — DRY RUN, no changes written" : ""}:`
  );
  console.log(`  Accounts scanned:  ${result.total}`);
  if (result.dryRun) {
    const would = result.entries.filter(e => e.outcome === "would-migrate");
    console.log(`  Would migrate:     ${would.length}`);
    for (const e of would) console.log(`    • ${e.accountUuid}`);
  } else {
    console.log(`  Migrated:          ${result.migrated}`);
    console.log(`  No legacy dir:     ${result.none}`);
    console.log(`  Skipped/no-op:     ${result.skipped}`);
    const dirs = (n: number): string => `${n} legacy dir${n === 1 ? "" : "s"}`;
    if (result.legacyDeleted > 0) {
      console.log(
        `  (${dirs(result.legacyDeleted)} deleted after successful migration)`
      );
    }
    if (result.legacyKeptForTranscripts > 0) {
      console.log(
        `  (${dirs(result.legacyKeptForTranscripts)} kept: transcripts inside, or a folder that cannot be read, #7056)`
      );
    }
  }
  console.log(`  Legacy remaining:  ${result.legacyRemaining}`);
  if (result.legacyRemaining === 0 && !result.dryRun) {
    console.log("");
    console.log(
      "  ✅ Zero legacy dirs remain — a follow-up PR may retire the transitional"
    );
    console.log(
      "     ~/.hapimatic-* deferral scan in isIsolatedAccountAnywhere (#1643 KD-6)."
    );
  }
  console.log("");
}

async function runMigrateConfigDirs(args: string[]): Promise<number> {
  // #7030: the folders this makes are the logins the node's own sessions run on.
  if (nodeAccountFoldersOffLimits()) {
    console.error(
      "Error: migrate-config-dirs does not run on a test instance, because it writes the node's own account folders (#7030). Run it on the node's own instance."
    );
    return 1;
  }
  const json = args.includes("--json") || args.includes("-j");
  const dryRun = args.includes("--dry-run") || args.includes("-n");
  const deleteLegacy = args.includes("--delete-legacy");
  try {
    const result = await sweepLegacyConfigDirs({ dryRun, deleteLegacy });
    if (json) console.log(JSON.stringify(result, null, 2));
    else printSweepHuman(result);
    return 0;
  } catch (err) {
    console.error(
      `Error: migrate-config-dirs sweep failed: ${err instanceof Error ? err.message : String(err)}`
    );
    return 1;
  }
}

/**
 * Issue #6997 (M12): the federation nodes holding an account, read as the idle
 * backstop reads them — the hub's `/api/federation/all-sessions` through the
 * same collector, matched by the account's uuid and its stored email. `null`
 * when the list cannot be read. Read-only.
 */
async function readHolderNodes(
  token: string,
  uuid: string
): Promise<Set<string> | null> {
  try {
    const resp = await fetch(
      `${configuration.serverUrl}/api/federation/all-sessions`,
      { headers: { Authorization: `Bearer ${token}` } }
    );
    if (!resp.ok) return null;
    const { sessions } = (await resp.json()) as {
      sessions?: RemoteBindingInput[];
    };
    const remote = collectRemoteBindings(
      sessions ?? [],
      Date.now(),
      resolveLiveFreshnessWindowMs()
    );
    // A store read that throws makes the holders unknown (the catch below),
    // never "matched by uuid only". An account the store does not hold has no
    // email to match, which is a real answer.
    const res = await accountStore.get(uuid);
    const email = res && res.ok ? res.account.emailAddress : undefined;
    return new Set([
      ...((email && remote.holderNodesByEmail.get(email)) || []),
      ...(remote.holderNodesByUuid.get(uuid) ?? []),
    ]);
  } catch {
    return null;
  }
}

/**
 * Issue #3784: READ-ONLY cross-node chain-probe. Reports, per federation node,
 * the sha256 refresh-token chain fingerprint for an account (a hash, never the
 * raw token) + the independence verdict for THIS node (independent / shared /
 * unknown). Never rotates or writes anything — the operator's tool to confirm
 * chains are independent and to detect a copy-collision.
 *
 * Issue #6997 (M12): the verdict is the idle backstop's own
 * (`assessChainIndependenceDetailed`, with its holder coverage, same-sign-in and
 * provenance checks) and names its cause, once for an account held here too and
 * once for one held only on another node, so the probe cannot disagree with it.
 */
async function runChainProbe(
  uuid: string | undefined,
  flags: ParsedFlags
): Promise<number> {
  if (!uuid || !UUID_REGEX.test(uuid)) {
    console.error("Error: chain-probe needs a canonical <account-uuid>.");
    console.error("Usage: hapi accounts chain-probe <account-uuid> [--json]");
    return 2;
  }
  try {
    // #6801: the house login (#5136), as sign-in-ages: CLI_API_TOKEN, else this
    // instance's settings.json token, sent only to a loopback server URL. #7862:
    // as the owner, like the daemon, because the verdict counts every session.
    const token = await authenticateCli(1, { signInAs: ownerAccessToken });
    const resp = await fetch(
      `${configuration.serverUrl}/api/federation/account-chain-fingerprints?accountUuid=${encodeURIComponent(uuid)}`,
      { headers: { Authorization: `Bearer ${token}` } }
    );
    if (!resp.ok) throw new Error(`chain-fingerprints HTTP ${resp.status}`);
    const body = (await resp.json()) as {
      fingerprints: Array<{
        nodeId: string;
        nodeLabel: string;
        self: boolean;
        fingerprint: string | null;
      }>;
      degraded: boolean;
    };
    // #6997 (M12): the backstop's own verdict and cause, from the backstop's
    // own inputs: this node's chain facts (the folder it would rotate), the
    // aggregator's answers, and the holder nodes from the hub's session list.
    const holders = await readHolderNodes(token, uuid);
    const facts = await readLocalChainFacts(uuid);
    const remote = remoteChainFromAggregatorBody(body);
    const assess = (mode: RemoteBindingMode) =>
      assessChainIndependenceDetailed(
        uuid,
        async () => facts.fingerprint,
        async () => remote,
        {
          mode,
          holderNodeIds: holders ?? new Set([UNKNOWN_HOLDER_NODE]),
          localFingerprint: facts.fingerprint,
          localDeadlineAt: facts.deadlineAt,
          localMarker: facts.marker,
          markerNamesCurrent:
            facts.fingerprint !== null &&
            facts.marker?.fingerprint === facts.fingerprint,
        }
      );
    const mixed = await assess("mixed");
    const remoteOnly = await assess("remote-only");
    const verdict = mixed.verdict;
    const holderList = holders === null ? null : [...holders].sort();
    if (flags.json) {
      console.log(
        JSON.stringify(
          {
            accountUuid: uuid,
            verdict,
            cause: mixed.cause,
            remoteOnly,
            holders: holderList,
            ...body,
          },
          null,
          2
        )
      );
      return 0;
    }
    console.log("");
    console.log(`Chain-probe ${uuid}:`);
    for (const e of body.fingerprints) {
      const fp = e.fingerprint ? `${e.fingerprint.slice(0, 16)}…` : "(none)";
      console.log(
        `  ${e.self ? "→ self " : "  peer "} ${e.nodeLabel.padEnd(16)} ${fp}`
      );
    }
    const why = (a: ChainAssessment): string =>
      a.cause ? `${a.verdict} (${a.cause})` : a.verdict;
    console.log(
      `  holders: ${holderList === null ? "unknown (the session list could not be read)" : holderList.length > 0 ? holderList.join(", ") : "none"}`
    );
    console.log(
      `  verdict, held here too:       ${why(mixed)}${body.degraded ? " (a peer was unreachable)" : ""}`
    );
    console.log(`  verdict, held only elsewhere: ${why(remoteOnly)}`);
    console.log("");
    return 0;
  } catch (err) {
    console.error(
      `Error: chain-probe failed: ${err instanceof Error ? err.message : String(err)}`
    );
    return 1;
  }
}

export const accountsCommand: CommandDefinition = {
  name: "accounts",
  requiresRuntimeAssets: false,
  run: async ({ commandArgs }) => {
    const sub = commandArgs[0];
    const rest = commandArgs.slice(1);
    let exit = 0;
    if (sub === "force-refresh") {
      exit = await runForceRefresh(rest[0], parseFlags(rest.slice(1)));
    } else if (sub === "chain-probe") {
      exit = await runChainProbe(rest[0], parseFlags(rest.slice(1)));
    } else if (sub === "sign-in-ages") {
      exit = await runSignInAges(parseSignInAgesFlags(rest));
    } else if (sub === "migrate-config-dirs") {
      exit = await runMigrateConfigDirs(rest);
    } else if (sub === undefined || sub === "--help" || sub === "-h") {
      exit = printHelp(false);
    } else {
      console.error(`Error: unknown subcommand '${sub}'`);
      console.error("");
      exit = printHelp(true);
    }
    process.exit(exit);
  },
};
