// SPDX-License-Identifier: AGPL-3.0-only
import type { HarnessDetectionDeps } from "../harness/harnessPollService";

/**
 * Detection fakes for every test that constructs `HarnessPollService` or the
 * harness routes (issue #6549, KD13: test safety by construction).
 *
 * `harnessDetectionFakes(overrides)` returns ALL seven detection deps. Every
 * member the test did not override records the call in `unexpected` and
 * throws. The service swallows throws by design, so a test must assert in
 * `afterEach` that `unexpected` is empty (`expectNoUnexpected`): that is how a
 * missing fake shows up, instead of a real `claude`, `codex`, `gemini` or
 * `opencode` being run, or the npm registry being fetched.
 *
 * A `resolveBinary` override may return only null or a made-up absolute path
 * under `FAKE_BIN_DIR` (a directory that does not exist); any other path is
 * recorded as unexpected and refused, so no fake can lead the service to a
 * real file.
 */

/** The made-up directory every fake binary path lives under. Never created. */
export const FAKE_BIN_DIR = "/nonexistent-6549-fake-bin";

/** A made-up absolute binary path under `FAKE_BIN_DIR`. */
export function fakeBinaryPath(name: string): string {
  return `${FAKE_BIN_DIR}/${name}`;
}

export interface HarnessDetectionFakes extends HarnessDetectionDeps {
  /** One line per call to a member the test did not override (or a refused
   *  `resolveBinary` result). */
  readonly unexpected: string[];
}

function describeArgs(args: unknown[]): string {
  return args
    .map(a => {
      if (a && typeof a === "object" && "id" in a) {
        return `<descriptor ${String((a as { id: unknown }).id)}>`;
      }
      return JSON.stringify(a);
    })
    .join(", ");
}

export function harnessDetectionFakes(
  overrides: Partial<HarnessDetectionDeps> = {}
): HarnessDetectionFakes {
  const unexpected: string[] = [];
  const refuse =
    (name: keyof HarnessDetectionDeps) =>
    (...args: unknown[]): never => {
      unexpected.push(`${name}(${describeArgs(args)})`);
      throw new Error(`harnessDetectionFakes: unexpected call to ${name}`);
    };

  const resolveOverride = overrides.resolveBinary;
  const resolveBinary: HarnessDetectionDeps["resolveBinary"] = resolveOverride
    ? descriptor => {
        const path = resolveOverride(descriptor);
        if (path !== null && !path.startsWith(`${FAKE_BIN_DIR}/`)) {
          unexpected.push(
            `resolveBinary(<descriptor ${descriptor.id}>) returned a path outside ${FAKE_BIN_DIR}: ${path}`
          );
          throw new Error(
            "harnessDetectionFakes: a fake binary path must be under FAKE_BIN_DIR"
          );
        }
        return path;
      }
    : refuse("resolveBinary");

  return {
    unexpected,
    resolveBinary,
    readIdentity: overrides.readIdentity ?? refuse("readIdentity"),
    runDetect: overrides.runDetect ?? refuse("runDetect"),
    fetchLatest: overrides.fetchLatest ?? refuse("fetchLatest"),
    fetchChangelog: overrides.fetchChangelog ?? refuse("fetchChangelog"),
    now: overrides.now ?? refuse("now"),
    sleep: overrides.sleep ?? refuse("sleep"),
  };
}

/** Throw when a fakes object recorded an unexpected call (for `afterEach`). */
export function expectNoUnexpected(fakes: HarnessDetectionFakes): void {
  if (fakes.unexpected.length > 0) {
    throw new Error(
      `harnessDetectionFakes recorded unexpected calls:\n  ${fakes.unexpected.join("\n  ")}`
    );
  }
}
