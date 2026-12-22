// SPDX-License-Identifier: AGPL-3.0-only
/**
 * hapimatic-private#7483: the editor's channel of `hapi acp`, claimed before any other
 * module runs.
 *
 * An editor reads JSON-RPC from the standard output of `hapi acp`, and nothing else may
 * stand there. Replacing `process.stdout.write` is not enough: Bun's `console.log` writes
 * to descriptor 1 itself, as do `fs.writeSync(1)` and a child that inherits standard
 * output. So the descriptor moves: the program restarts itself once in place
 * (`process.execve`, the same process id) through a shell that puts the editor's channel
 * on descriptor 3 and makes descriptor 1 standard error. Whatever prints, by any way,
 * then prints to standard error. JSON-RPC goes to descriptor 3 only.
 *
 * Where a restart is not possible (Windows, no `/bin/sh`, a failed `execve`), the guard
 * inside the process stays: the console and `process.stdout` go to standard error, but a
 * write to descriptor 1 or an inherited standard output still reaches the editor.
 *
 * This must be the first import of `index.ts` and `bootstrap.ts`, and may import nothing
 * that prints (`runnerImportGuard.test.ts`). For every other command it does nothing.
 */
import { accessSync, constants, write } from "node:fs";
import { Writable } from "node:stream";

import { getCliArgs } from "@/utils/cliArgs";

/** The editor's channel in the restarted program. */
const PROTOCOL_FD = 3;

/**
 * Names the process that restarted itself. The restart keeps the process id, so the value
 * is this process's own id exactly once: after the restart. A child that inherits the
 * variable has another id and restarts by itself.
 */
const RESTARTED_PID = "HAPI_ACP_RESTARTED_PID";

/**
 * What the shell changes on the way, as JSON: it drops every variable whose name it cannot
 * hold (`npm_config_@scope:registry`, `a.b`) and gives a few others a value of its own, or
 * none (measured with dash, busybox and bash as `sh`; bash's counters, such as `RANDOM`,
 * are left out). The restarted program puts them back (null: there was none).
 */
const KEPT_ENV = "HAPI_ACP_RESTARTED_ENV";
const SHELL_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SHELL_BOOKS = [
  "PWD",
  "OLDPWD",
  "SHLVL",
  "_",
  "IFS",
  "OPTIND",
  "OPTERR",
  "PPID",
  "PS1",
  "PS2",
  "SHELLOPTS",
  "BASHOPTS",
  "POSIXLY_CORRECT",
];

function keptEnv(): string {
  const kept: Record<string, string | null> = {};
  for (const name of SHELL_BOOKS) kept[name] = process.env[name] ?? null;
  for (const [name, value] of Object.entries(process.env)) {
    if (!SHELL_NAME.test(name)) kept[name] = value ?? null;
  }
  return JSON.stringify(kept);
}

function restoreEnv(): void {
  const kept = JSON.parse(process.env[KEPT_ENV] ?? "{}") as Record<
    string,
    string | null
  >;
  for (const [name, value] of Object.entries(kept)) {
    if (value === null) delete process.env[name];
    else process.env[name] = value;
  }
}

const SHELL = "/bin/sh";
/** `$0` is the program. The order matters: 3 takes the editor's channel before 1 changes. */
const MOVE_DESCRIPTORS = 'exec "$0" "$@" 3>&1 1>&2';

/**
 * Bun's own arguments of a source run (`bun --preload x index.ts`), to be given again.
 * Not `--cwd`: it is applied already, and a relative one would be applied twice.
 */
function runtimeArgs(): string[] {
  const args: string[] = [];
  for (let i = 0; i < process.execArgv.length; i++) {
    const arg = process.execArgv[i];
    if (arg === "--cwd") i++;
    else if (!arg.startsWith("--cwd=")) args.push(arg);
  }
  return args;
}

/** Restarts the program with the descriptors moved. Returns only when that is impossible. */
function restart(args: string[]): void {
  // Under Node a failed execve aborts the process; under Bun it throws.
  if (!process.versions.bun || process.platform === "win32") return;
  const compiled = Bun.main.includes("$bunfs");
  const entry = compiled ? [] : [...runtimeArgs(), Bun.main];
  try {
    // After the shell has taken over there is no way back, so look first.
    accessSync(SHELL, constants.X_OK);
    accessSync(process.execPath, constants.X_OK);
    process.execve?.(
      SHELL,
      [SHELL, "-c", MOVE_DESCRIPTORS, process.execPath, ...entry, ...args],
      {
        ...process.env,
        [RESTARTED_PID]: String(process.pid),
        [KEPT_ENV]: keptEnv(),
      }
    );
  } catch {
    // The guard inside the process takes over.
  }
}

const LONGEST_WAIT_MS = 50;

/**
 * Writes to a descriptor, one chunk after the other. The descriptor may be non-blocking,
 * so a full channel answers EAGAIN: wait and go on, a little longer each time (a fixed
 * 1 ms took a fifth of a core while an editor stalled). Any other error goes to the
 * stream, where the transport sees that the editor is gone (#3260).
 */
function descriptorWriter(fd: number): Writable {
  return new Writable({
    write(chunk: Buffer, _encoding, done): void {
      let offset = 0;
      let wait = 1;
      const writeRest = (): void => {
        write(fd, chunk, offset, chunk.length - offset, null, (error, n) => {
          if (error?.code === "EAGAIN") {
            setTimeout(writeRest, wait);
            wait = Math.min(wait * 2, LONGEST_WAIT_MS);
            return;
          }
          if (error) {
            done(error);
            return;
          }
          wait = 1;
          offset += n;
          if (offset < chunk.length) writeRest();
          else done();
        });
      };
      writeRest();
    },
  });
}

/** Without a restart: the original `process.stdout` carries the JSON-RPC lines. */
function standardOutputWriter(): Writable {
  const original = process.stdout.write.bind(process.stdout);
  return new Writable({
    write(chunk: Buffer, encoding, done): void {
      original(chunk, encoding, done);
    },
    // Bun reports a write as done while it still waits for its reader; `end` does not.
    final(done): void {
      process.stdout.end(() => done());
    },
  });
}

type ConsoleFunction = (...data: unknown[]) => unknown;

/**
 * Binds the console to the `process.stderr` STREAM. Bun's own console writes to the
 * descriptor and waits: once 64 kB stand unread on standard error, the whole process
 * stops. The object itself stays, because `console.Console` lives on it.
 */
function bindConsoleToStderr(): void {
  const target = new console.Console(process.stderr, process.stderr);
  const functions = target as unknown as Record<string, ConsoleFunction>;
  const own = console as unknown as Record<string, unknown>;
  for (const name of Object.getOwnPropertyNames(console)) {
    if (name !== "Console" && typeof functions[name] === "function") {
      own[name] = functions[name].bind(target);
    }
  }
  // Bun's `Console` prints the stack of a trace without its text.
  own.trace = (...data: unknown[]): void => {
    target.error(...data);
    target.error(new Error().stack?.split("\n").slice(1).join("\n"));
  };
  // `console.write` is Bun's own; `Console` has none.
  own.write = (...data: (string | ArrayBufferView | ArrayBuffer)[]): number => {
    const bytes = Buffer.concat(
      data.map(part => {
        if (typeof part === "string") return Buffer.from(part);
        return ArrayBuffer.isView(part)
          ? Buffer.from(part.buffer, part.byteOffset, part.byteLength)
          : Buffer.from(part);
      })
    );
    process.stderr.write(bytes);
    return bytes.length;
  };
}

function claim(): Writable | null {
  const args = getCliArgs();
  if (args[0] !== "acp") return null;

  const restarted = process.env[RESTARTED_PID] === String(process.pid);
  delete process.env[RESTARTED_PID];
  if (restarted) restoreEnv();
  delete process.env[KEPT_ENV];
  if (!restarted) restart(args);

  // A reader that is gone must not end the process. On `process.stdout` that is the
  // editor itself where the restart was not possible: one failed write is an `'error'` on
  // the writer AND on `process.stdout`, and a listener on either one alone does not
  // suffice (#3260, a real broken pipe). The transport listens on the writer.
  process.stdout.on("error", () => {});
  process.stderr.on("error", () => {});
  const output = restarted
    ? descriptorWriter(PROTOCOL_FD)
    : standardOutputWriter();
  // After a restart too: one queue keeps the texts whole, and the exit waits for it.
  process.stdout.write = process.stderr.write.bind(process.stderr);
  bindConsoleToStderr();
  return output;
}

/** Where `hapi acp` writes its JSON-RPC lines; null for every other command. */
export const acpOutput: Writable | null = claim();
