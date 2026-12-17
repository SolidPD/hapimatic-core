// SPDX-License-Identifier: AGPL-3.0-only
/**
 * `hapi selftest tool-extraction` (#7324 R5): the compiled binary unpacks its own
 * embedded tool archives (difftastic, ripgrep, git-lfs) the way a first start
 * does, through `ensureRuntimeDir` and the binary's embedded files, into a fresh
 * scratch folder under the temp directory (never HAPI_HOME), then runs each
 * unpacked tool once. The build runs it on every binary it can execute and
 * fails when it fails, the release build's host target included, so a binary
 * whose `tar` cannot unpack its tools on that platform never ships.
 *
 * Why a build check: the runtime key does not change when `tar` does, so an
 * existing node reuses the tools an older binary unpacked, and nothing else runs
 * the bundled `tar` inside a compiled binary before a runtime folder is new.
 *
 * Failures stay narrow, because this check gates the release build: each tool
 * gets 20 s; the peak-memory read never fails the check (it prints `n/a`); the
 * scratch folder is removed in a `finally`, and a folder that will not go only
 * warns. Not listed in the help text: it is a build check.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { platform, tmpdir } from "node:os";
import { join } from "node:path";
import { isBunCompiled } from "@/projectPath";
import {
  ensureRuntimeDir,
  isRuntimeDirReady,
  populateFromEmbeddedAssets,
} from "@/runtime/assets";
import { runtimeAssetsKey } from "@/runtime/assetsKey";
import { GIT_LFS_DIR } from "@/runtime/toolExtraction";
import { removeScratchDir } from "./selftest";

const TOOL_TIMEOUT_MS = 20_000;

/** Each unpacked tool and the arguments that make it print its version and exit 0. */
function toolRuns(unpacked: string): Array<[string, string, string[]]> {
  const exe = platform() === "win32" ? ".exe" : "";
  return [
    ["difft", join(unpacked, `difft${exe}`), ["--version"]],
    ["rg", join(unpacked, `rg${exe}`), ["--version"]],
    ["git-lfs", join(unpacked, GIT_LFS_DIR, `git-lfs${exe}`), ["version"]],
  ];
}

/** This process's peak resident memory in MB, or `n/a` when the runtime cannot say. */
function peakMemoryMb(): string {
  try {
    const kilobytes = process.resourceUsage().maxRSS;
    return Number.isFinite(kilobytes) && kilobytes > 0
      ? String(Math.round(kilobytes / 1024))
      : "n/a";
  } catch {
    return "n/a";
  }
}

/** 0 when every tool unpacked and ran, 1 otherwise, 2 when not compiled. */
export async function runToolExtractionSelftest(): Promise<number> {
  if (!isBunCompiled()) {
    console.error(
      "tool-extraction selftest: runs only inside a compiled hapi binary (it unpacks the binary's own embedded archives)"
    );
    return 2;
  }
  const started = performance.now();
  const base = mkdtempSync(join(tmpdir(), "hapi-selftest-tools-"));
  let cause = "";
  try {
    const key = runtimeAssetsKey();
    const dir = await ensureRuntimeDir({
      baseDir: base,
      key,
      populate: populateFromEmbeddedAssets,
      log: () => {},
    });
    if (!isRuntimeDirReady(dir, key)) {
      throw new Error(
        `${dir} is not a complete runtime folder after the unpack`
      );
    }
    for (const [tool, path, args] of toolRuns(join(dir, "tools", "unpacked"))) {
      const run = spawnSync(path, args, {
        encoding: "utf-8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: TOOL_TIMEOUT_MS,
      });
      if (run.error) {
        throw new Error(`${tool} did not run: ${run.error.message}`);
      }
      if (run.status !== 0) {
        const why = run.stderr.trim().slice(0, 200);
        throw new Error(
          `${tool} exited ${run.status ?? run.signal}${why ? `: ${why}` : ""}`
        );
      }
    }
  } catch (err) {
    cause = err instanceof Error ? err.message : String(err);
  } finally {
    try {
      await removeScratchDir(base);
    } catch (err) {
      console.warn(
        `tool-extraction selftest: scratch folder ${base} not removed: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }
  if (cause) {
    console.error(`tool-extraction selftest: FAILED: ${cause}`);
    return 1;
  }
  const elapsed = Math.round(performance.now() - started);
  console.log(
    `tool-extraction selftest: ok (${elapsed} ms, maxRSS ${peakMemoryMb()} MB)`
  );
  return 0;
}
