// SPDX-License-Identifier: AGPL-3.0-only
/**
 * No module of the web app waits at its top level (#8057).
 *
 * WebKit (Safari, every browser on an iPhone) hangs for good when a page is
 * loaded anew while one of its modules is still waiting there: the old page's
 * module evaluation keeps the main thread busy, and the new page never starts.
 * noVNC 1.7.0 waited like that for up to seconds, for a test of the machine's
 * video decoder, and every session view loaded it in advance.
 *
 * `vite.config.ts` uses both parts: the build changes noVNC's one line, and it
 * fails when any chunk still holds a top-level `await`.
 * `topLevelAwait.test.ts` says the same for every pull request.
 */

/** The file of `@novnc/novnc` that holds the wait, matched by package path. */
const NOVNC_VIDEO_TEST_FILE = /\/@novnc\/novnc\/core\/util\/browser\.js$/;

const NOVNC_WAIT =
  "supportsWebCodecsH264Decode = await _checkWebCodecsH264DecodeSupport();";

/**
 * noVNC's own fix (novnc/noVNC commit 7834e66733, after release 1.7.0), plus an
 * answer for a test that fails: no import takes its error any more, and a
 * machine whose test fails cannot decode H.264. noVNC reads the flag when a
 * connection starts, so a late yes counts for the next connection.
 *
 * It changes a file under the MPL-2.0 and stays under that licence;
 * THIRD-PARTY-NOTICES.md names it (CHANGED_PACKAGES in generate-sbom-v1.ts).
 */
const NOVNC_NO_WAIT = `_checkWebCodecsH264DecodeSupport().then(
    (result) => { supportsWebCodecsH264Decode = result; },
    () => {},
);`;

export function isNovncVideoTestFile(id: string): boolean {
  return NOVNC_VIDEO_TEST_FILE.test(id.replace(/\\/g, "/").split("?")[0]);
}

/** `code` with the video test started and not waited for. */
export function withoutNovncWait(code: string): string {
  if (code.split(NOVNC_WAIT).length !== 2) {
    throw new Error(
      "noVNC's top-level wait is not where web/src/lib/topLevelAwait.ts expects it. " +
        "A noVNC release after 1.7.0 no longer has it: then remove this step " +
        "(isNovncVideoTestFile, withoutNovncWait, their use in vite.config.ts " +
        "and CHANGED_PACKAGES in scripts/generate-sbom-v1.ts)."
    );
  }
  return code.replace(NOVNC_WAIT, () => NOVNC_NO_WAIT);
}

const FUNCTION_NODES = new Set([
  "FunctionDeclaration",
  "FunctionExpression",
  "ArrowFunctionExpression",
]);

/** The start offsets of every `await` outside a function, in an ESTree tree. */
export function topLevelAwaits(node: unknown): number[] {
  if (Array.isArray(node)) return node.flatMap(topLevelAwaits);
  if (typeof node !== "object" || node === null) return [];
  const { type, start } = node as { type?: string; start?: number };
  if (type !== undefined && FUNCTION_NODES.has(type)) return [];
  const own =
    type === "AwaitExpression" ||
    (type === "ForOfStatement" && (node as { await?: boolean }).await === true)
      ? [start ?? 0]
      : [];
  return [...own, ...Object.values(node).flatMap(topLevelAwaits)];
}
