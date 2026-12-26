// SPDX-License-Identifier: AGPL-3.0-only
import chalk from "chalk";
import type { Writable } from "node:stream";
import { authAndSetupMachineIfNeeded } from "@/ui/auth";
import { initializeToken } from "@/ui/tokenInit";
import { maybeAutoStartServer } from "@/utils/autoStartServer";
import { logger } from "@/ui/logger";
import { acpOutput } from "./acpOutput";
import { readStartedBy, STARTED_BY_REFUSAL, type StartedBy } from "./startedBy";
import type { CommandDefinition } from "./types";

/** An editor that has stopped reading must not keep the process longer than this. */
const LAST_WRITE_TIMEOUT_MS = 2_000;

/**
 * Ends the editor's channel and waits for the last write there and on standard error. A
 * write is done some time after it was handed over, so an exit at once would lose the
 * last answers of an editor that sent its requests and closed its end, and the last
 * diverted texts (#7483). `end`, because the callback of a write comes too early: Bun
 * calls it while the text still waits for its reader.
 */
async function finishWrites(output: Writable): Promise<void> {
  const written = [
    new Promise<void>(resolve => output.end(() => resolve())),
    new Promise<void>(resolve => process.stderr.end(() => resolve())),
  ];
  // An answer that is ready only now is too late, and a write after `end` would throw
  // away the answers that still wait for a slow reader.
  output.write = () => false;
  await Promise.race([
    Promise.all(written),
    new Promise<void>(resolve => setTimeout(resolve, LAST_WRITE_TIMEOUT_MS)),
  ]);
}

/**
 * Issue #1906 — `hapi acp` command. Exposes Hapimatic AS an ACP agent over
 * stdio so an editor (Zed/Neovim) can drive a governed Claude session. The
 * static command route is repo-sanctioned ("the ACP backend stays core",
 * `cli/CLAUDE.md`); an extension route is rejected.
 *
 * Modeled on `commands/opencode.ts` (the post-extension-migration static-command
 * pattern; `commands/codex.ts`/`gemini.ts` no longer exist). The critical
 * difference: ACP speaks JSON-RPC over standard output, and the ACP
 * specification allows nothing else there. This command installs no guard for
 * that: `acpOutput.ts`, the first import of the program, has moved the editor's
 * channel away before any module here ran, so `maybeAutoStartServer()`'s
 * console.log lines, the logger, a library or a child process print to standard
 * error (#7483). On Windows the channel cannot move: there the console and
 * process.stdout still print to standard error, but a child process that inherits
 * standard output reaches the editor. A line that is not JSON-RPC ends the
 * connection of Hapimatic's own transport; the editors whose code was read answer
 * it with an error, or skip it, and go on.
 */
export const acpCommand: CommandDefinition = {
  name: "acp",
  requiresRuntimeAssets: true,
  run: async ({ commandArgs }) => {
    let startedBy: StartedBy | undefined;
    for (let i = 0; i < commandArgs.length; i++) {
      if (commandArgs[i] === "--started-by") {
        const word = readStartedBy(commandArgs, i++);
        if (word === null) {
          // Before the `try`: its `catch` reports to the hub, and a typing mistake is no
          // fault of Hapimatic (#7541).
          process.stderr.write(
            `${chalk.red("Error:")} ${STARTED_BY_REFUSAL}\n`
          );
          process.exit(1);
        }
        startedBy = word;
      }
    }

    try {
      if (acpOutput === null) {
        throw new Error("`acp` must be the first argument of hapi");
      }

      // initializeToken throws cleanly on a non-TTY pipe with no token
      // ("CLI_API_TOKEN is required ... run `hapi auth login`") — a clean
      // editor-side failure, never an interactive hang.
      await initializeToken();
      await maybeAutoStartServer();
      await authAndSetupMachineIfNeeded();

      const { AcpIngressServer } =
        await import("@/agent/backends/acp/AcpIngressServer");
      const server = new AcpIngressServer({
        input: process.stdin,
        output: acpOutput,
        startedBy,
      });
      logger.debug("[ACP] ingress server listening on stdio");

      // Block until the editor disconnects (input stream ends). shutdown() has
      // already torn down every session (servers + api sockets closed) by the
      // time this resolves, so exit cleanly — a disconnected stdio client means
      // the command is done.
      await server.whenClosed;
      await finishWrites(acpOutput);
      process.exit(0);
    } catch (error) {
      logger.reportCaught(error, {
        category: "acp-ingress",
        severity: "error",
      });
      process.stderr.write(
        `${chalk.red("Error:")} ${
          error instanceof Error ? error.message : "Unknown error"
        }\n`
      );
      if (process.env.DEBUG) {
        process.stderr.write(`${String(error)}\n`);
      }
      process.exit(1);
    }
  },
};
