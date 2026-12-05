// SPDX-License-Identifier: AGPL-3.0-only

/*
 * Version comparison for Hapimatic's own update channel. Moved unchanged from
 * `server/src/web/routes/update.ts` (issue #6215) so modules under
 * `server/src/update/` can use it without importing from `web/routes`;
 * `update.ts` re-exports it for its existing importers.
 */

/**
 * Compare two versions using the repo grammar `^(\d+)\.(\d+)\.(\d+)(-[A-Z]{1,2})?$`.
 * A suffixed version is a PRERELEASE of the unsuffixed one (X.Y.Z-AA < X.Y.Z);
 * two suffixes compare lexicographically. Returns -1 | 0 | 1 (a vs b).
 */
export function compareVersions(a: string, b: string): -1 | 0 | 1 {
  const strip = (v: string): string => v.replace(/^v/, "");
  const parse = (v: string): { core: number[]; suffix: string } => {
    const s = strip(v);
    const dash = s.indexOf("-");
    const core = (dash === -1 ? s : s.slice(0, dash))
      .split(".")
      .map(n => Number.parseInt(n, 10) || 0);
    const suffix = dash === -1 ? "" : s.slice(dash + 1);
    return { core, suffix };
  };
  const pa = parse(a);
  const pb = parse(b);
  for (let i = 0; i < 3; i++) {
    const ai = pa.core[i] ?? 0;
    const bi = pb.core[i] ?? 0;
    if (ai > bi) return 1;
    if (ai < bi) return -1;
  }
  // Cores equal — no-suffix outranks suffix (suffix is a prerelease).
  if (pa.suffix === "" && pb.suffix === "") return 0;
  if (pa.suffix === "" && pb.suffix !== "") return 1;
  if (pa.suffix !== "" && pb.suffix === "") return -1;
  if (pa.suffix > pb.suffix) return 1;
  if (pa.suffix < pb.suffix) return -1;
  return 0;
}
