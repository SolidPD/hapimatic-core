// SPDX-License-Identifier: MIT AND AGPL-3.0-only
/**
 * Low-level ripgrep wrapper - just arguments in, string out
 */

import { spawn } from "child_process";
import { join, resolve } from "path";
import { platform } from "os";
import { runtimePath } from "@/projectPath";
import { withBunRuntimeEnv } from "@/utils/bunRuntime";

export interface RipgrepResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface RipgrepOptions {
  cwd?: string;
}

function getBinaryPath(): string {
  const platformName = platform();
  const binaryName = platformName === "win32" ? "rg.exe" : "rg";
  return resolve(join(runtimePath(), "tools", "unpacked", binaryName));
}

export function run(
  args: string[],
  options?: RipgrepOptions
): Promise<RipgrepResult> {
  return runWithBinary(getBinaryPath(), args, options);
}

/**
 * Run the rg binary at `binaryPath`. Tests call it with stand-in binaries;
 * production calls `run`, which passes the unpacked rg. The path is its own
 * argument, never a field of `RipgrepOptions`, because those options sit next
 * to an RPC input and a path to an executable must never ride in one.
 */
export function runWithBinary(
  binaryPath: string,
  args: string[],
  options?: RipgrepOptions
): Promise<RipgrepResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(binaryPath, args, {
      stdio: ["pipe", "pipe", "pipe"],
      cwd: options?.cwd,
      env: withBunRuntimeEnv(),
    });

    let stdout = "";
    let stderr = "";

    child.stdout.on("data", data => {
      stdout += data.toString();
    });

    child.stderr.on("data", data => {
      stderr += data.toString();
    });

    // Settle once: an `error` may follow `close`, or the reverse.
    let settled = false;

    // A child ended by a signal gets `code === null`, so check the signal
    // first: a signal death is a failure that names the signal (#7352), never
    // success with exit code 0. Exit codes 0 (a match), 1 (no match) and 2
    // (an error) are reported as they are.
    child.on("close", (code, signal) => {
      if (settled) return;
      settled = true;
      if (signal) {
        const why = stderr.trim().slice(0, 200);
        reject(
          new Error(`rg ended by signal ${signal}${why ? `: ${why}` : ""}`)
        );
        return;
      }
      if (code === null) {
        reject(new Error("rg ended without an exit code"));
        return;
      }
      resolve({ exitCode: code, stdout, stderr });
    });

    child.on("error", err => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}
