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
 */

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
