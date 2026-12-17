// SPDX-License-Identifier: MIT AND AGPL-3.0-only
/**
 * Low-level difftastic wrapper - just arguments in, string out
 */

import { spawn } from "child_process";
import { join, resolve } from "path";
import { platform, arch } from "os";
import { runtimePath } from "@/projectPath";

export interface DifftasticResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface DifftasticOptions {
  cwd?: string;
}

/**
 * Get the platform-specific binary path
 */
export function getBinaryPath(): string {
  const platformName = platform();
  const binaryName = platformName === "win32" ? "difft.exe" : "difft";
  return resolve(join(runtimePath(), "tools", "unpacked", binaryName));
}

/**
 * Run difftastic with the given arguments
 * @param args - Array of command line arguments to pass to difftastic
 * @param options - Options for difftastic execution
 * @returns Promise with exit code, stdout and stderr
 */
export function run(
  args: string[],
  options?: DifftasticOptions
): Promise<DifftasticResult> {
  return runWithBinary(getBinaryPath(), args, options);
}

/**
 * Run the difft binary at `binaryPath`. Tests call it with stand-in binaries;
 * production calls `run`, which passes the unpacked difft. The path is its own
 * argument, never a field of `DifftasticOptions`, because those options sit
 * next to an RPC input and a path to an executable must never ride in one.
 */
export function runWithBinary(
  binaryPath: string,
  args: string[],
  options?: DifftasticOptions
): Promise<DifftasticResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(binaryPath, args, {
      stdio: ["pipe", "pipe", "pipe"],
      cwd: options?.cwd,
      env: {
        ...process.env,
        // Force color output when needed
        FORCE_COLOR: "1",
      },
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
    // first: a signal death is a failure that names the signal (#7352 R4),
    // never success with exit code 0 (on a Pi 5, jemalloc's page-size abort).
    child.on("close", (code, signal) => {
      if (settled) return;
      settled = true;
      if (signal) {
        const why = stderr.trim().slice(0, 200);
        reject(
          new Error(`difft ended by signal ${signal}${why ? `: ${why}` : ""}`)
        );
        return;
      }
      if (code === null) {
        reject(new Error("difft ended without an exit code"));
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
