// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The ONE parser of `HAPI_ACCOUNT_CONFIG_SHARED`, the per-instance kill switch of
 * the machine-wide account-config layout (#1643).
 *
 * Lifted here (#7251 R5) so the cli and the server read the switch through one
 * definition: the cli decides the folder a session reads
 * (`resolveAccountConfigsDir`, `cli/src/configuration.ts`) and the server decides
 * the folder a sign-in writes (`resolveSignInWriteTarget`,
 * `server/src/services/isolatedCredentialsSync.ts`). Two copies of this check
 * could drift, and a drift writes a new refresh token into a folder no session
 * reads, or into two folders at once (finding C-1 of the #6997 PR 3 review).
 *
 * Pure, no `node:` imports, so it lives in the `@hapi/protocol` root like
 * `accountConfigDims.ts` (#3246).
 *
 * It also holds the ONE rule for when this machine's account folders are off
 * limits to an instance ({@link accountFoldersOffLimits}, #7030).
 */
import type { InstanceKind } from "./instanceKind";

/**
 * `true` (the machine-wide layout under `${XDG_CONFIG_HOME:-~/.config}/hapimatic`)
 * unless the lowercased value is exactly `0`, `false`, `no` or `off` (the
 * per-instance layout under `<HAPI_HOME>/account-configs`). There is no trim: a
 * value with surrounding spaces reads as the machine-wide layout, as both readers
 * did before this module existed.
 */
export function accountConfigsSharedFromEnvValue(
  value: string | undefined
): boolean {
  const flag = (value ?? "").toLowerCase();
  return !(flag === "0" || flag === "false" || flag === "no" || flag === "off");
}

/**
 * Issue #7030: whether the machine-wide account folders are off limits to this
 * instance. They hold the logins the node's real sessions run on, so a TEST
 * instance never runs in, renews, copies or writes one.
 *
 * Only with the machine-wide layout: under the per-instance layout the folders are
 * inside the instance's own data. Never on a tenant VM: a tenant session binds only
 * through its account folder (#4349), whatever kind that machine reads as.
 */
export function accountFoldersOffLimits(
  kind: InstanceKind,
  shared: boolean,
  tenant: boolean
): boolean {
  return kind === "test" && shared && !tenant;
}
