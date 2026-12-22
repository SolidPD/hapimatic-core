// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Issue #7251: the server's account-configs layout decisions, in one place.
 *
 * Every Claude session reads its account folder from one of two layouts: the
 * machine-wide `${XDG_CONFIG_HOME:-~/.config}/hapimatic/account-configs` (the
 * default) or the per-instance `<dataDir>/account-configs`
 * (`HAPI_ACCOUNT_CONFIG_SHARED` set to `0`, `false`, `no` or `off`). The
 * DAEMON's env decides which one its sessions read, and the switch's
 * documented home is the daemon unit, so a server that read only its own env
 * could write a sign-in into a folder no session of this instance reads
 * (finding C-1 of the #6997 PR 3 review).
 */
import { homedir } from "node:os";
import { join } from "node:path";
import {
  accountConfigsSharedFromEnvValue,
  accountFoldersOffLimits,
} from "@hapi/protocol/accountConfigLayout";
import type { InstanceKind } from "@hapi/protocol/instanceKind";
import { isTenantVm } from "@hapi/protocol/tenantMode";
import type { DaemonLayoutReport, DaemonLayoutUnknown } from "./accountHealth";
import type { IsolatedCredentialsSyncOptions } from "./isolatedCredentialsSync";
import { getServerInstanceKind } from "./serverInstanceKind";

/** Why the env, not the daemon, decided the layout. */
export type AccountConfigsLayoutFallback =
  | DaemonLayoutUnknown
  | "no-reader"
  | "read-failed";

export type ResolvedAccountConfigsLayout =
  | { shared: boolean; source: "daemon"; reason: null }
  | { shared: boolean; source: "env"; reason: AccountConfigsLayoutFallback };

export interface AccountConfigsLayoutInput {
  /**
   * This server's own daemon's report (`localDaemonAccountConfigsShared` over
   * the stored machine records). Absent: the env decides (`no-reader`).
   */
  readDaemonLayout?: () => DaemonLayoutReport;
  /** The env the fallback parses `HAPI_ACCOUNT_CONFIG_SHARED` from. */
  env: NodeJS.ProcessEnv;
  /** Where the once-per-process lines go; defaults to console.log. */
  log?: (line: string) => void;
}

/** One line per server process for each, on latches of their own (R4). */
let disagreementReported = false;
let fallbackReported = false;

/** Test seam: forget that this process already logged either line. */
export function resetAccountConfigsLayoutLatchesForTests(): void {
  disagreementReported = false;
  fallbackReported = false;
}

function layoutName(shared: boolean): string {
  return shared ? "machine-wide" : "per-instance";
}

/**
 * Issue #7251 (R4, R8): the ONE resolver of the layout this instance's
 * sessions read, shared by the sign-in, the usage reader and the account
 * health readers: the daemon's report when it gives a boolean, else this
 * process's env through the shared parser (ruling D2-7251). It logs one line
 * per process when the two disagree (the daemon's wins) and one line per
 * process when it falls back to the env, naming why. A reader that throws is
 * a fallback (`read-failed`), so this never throws on the reader's account.
 */
export function resolveAccountConfigsLayout(
  input: AccountConfigsLayoutInput
): ResolvedAccountConfigsLayout {
  const log = input.log ?? console.log;
  let report: DaemonLayoutReport | null = null;
  let reason: AccountConfigsLayoutFallback = "no-reader";
  if (input.readDaemonLayout) {
    try {
      report = input.readDaemonLayout();
      if (report.shared === null) reason = report.reason;
    } catch {
      reason = "read-failed";
    }
  }
  const fromEnv = accountConfigsSharedFromEnvValue(
    input.env.HAPI_ACCOUNT_CONFIG_SHARED
  );
  if (report !== null && report.shared !== null) {
    if (report.shared !== fromEnv && !disagreementReported) {
      disagreementReported = true;
      log(
        `[accounts] layout: this server's own daemon reports the ${layoutName(report.shared)} account-configs layout, this process's env reads ${layoutName(fromEnv)}; using the daemon's`
      );
    }
    return { shared: report.shared, source: "daemon", reason: null };
  }
  if (!fallbackReported) {
    fallbackReported = true;
    log(
      `[accounts] layout: this server's own daemon has not reported its account-configs layout (${reason}); using this process's env, which reads ${layoutName(fromEnv)}`
    );
  }
  return { shared: fromEnv, source: "env", reason };
}

/** {@link signInLayoutOptions}'s input: the layout's, and which machine this is. */
export interface SignInLayoutInput extends AccountConfigsLayoutInput {
  /** This server's kind; defaults to the boot's reading (#7030). */
  instanceKind?: InstanceKind;
  /** Whether this is a tenant VM; defaults to the machine's markers (#7030). */
  tenantVm?: () => boolean;
}

/**
 * Issue #7251 (R9): a sign-in's isolated-credentials options with its resolved
 * layout, or null when the sign-in writes no account folder (the store keeps the
 * token). That is so when the layout cannot be resolved at all, because a guessed
 * layout could put the token in a sibling instance's folder, and on a test
 * instance with the machine-wide layout (#7030, D1), because that folder is the
 * node's own login. Never throws.
 */
export function signInLayoutOptions(
  base: IsolatedCredentialsSyncOptions,
  input: SignInLayoutInput,
  accountUuid: string
): IsolatedCredentialsSyncOptions | null {
  const log = input.log ?? console.log;
  const signIn = `[accounts] sign-in ${accountUuid.slice(0, 8)}`;
  try {
    const { shared } = resolveAccountConfigsLayout(input);
    const kind = input.instanceKind ?? getServerInstanceKind();
    if (
      accountFoldersOffLimits(kind, shared, (input.tenantVm ?? isTenantVm)())
    ) {
      log(
        `${signIn}: a sign-in on a test instance stays on it (#7030); the node's account folder and its marker are not written`
      );
      return null;
    }
    return { ...base, accountConfigsShared: shared };
  } catch (err) {
    log(
      `${signIn}: the account-configs layout could not be resolved (${err instanceof Error ? err.message : String(err)}); no account folder is written`
    );
    return null;
  }
}

/**
 * #4349: the base the in-VM sign-in creates `<base>/<uuid>` under — the same base the cli spawn
 * path binds `CLAUDE_CONFIG_DIR` from (`resolveAccountConfigsDir` in `cli/src/configuration.ts`,
 * #1643). By default it is the machine-global `${XDG_CONFIG_HOME:-~/.config}/hapimatic/account-configs`.
 * Under the `HAPI_ACCOUNT_CONFIG_SHARED` ∈ {0,false,no,off} kill switch it is the per-instance
 * `<dataDir>/account-configs`. This reads the SERVER's env: the VM env file
 * `~/.config/hapimatic/env` feeds both the server and the daemon unit, so the switch set there
 * reaches both. Without a `dataDir` the per-instance layout cannot be named, so the shared base is
 * kept. #7251: moved here from `accountLoginService.ts`, reading the switch through the shared
 * parser; it keeps following the server's env (named limit O5).
 */
export function resolveInVmAccountConfigsDir(opts: {
  dataDir?: string;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
}): string {
  const env = opts.env ?? process.env;
  const shared = accountConfigsSharedFromEnvValue(
    env.HAPI_ACCOUNT_CONFIG_SHARED
  );
  if (!shared && opts.dataDir) return join(opts.dataDir, "account-configs");
  const xdgConfigBase =
    env.XDG_CONFIG_HOME?.trim() || join(opts.homeDir ?? homedir(), ".config");
  return join(xdgConfigBase, "hapimatic", "account-configs");
}
