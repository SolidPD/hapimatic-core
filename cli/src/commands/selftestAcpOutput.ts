// SPDX-License-Identifier: AGPL-3.0-only
/**
 * `hapi selftest acp-output` (hapimatic-private#7483): in a `hapi acp` process nothing
 * but JSON-RPC reaches standard output, whatever prints.
 *
 * One check serves the test (`selftestAcpOutput.test.ts`, on the source) and the build
 * (this verb, on the binary it built). `checkAcpOutput` starts the real `hapi acp` as a
 * process of its own, with a scratch home and an environment built from nothing, and
 * talks to it as an editor does. A probe extension, loaded through the product's own
 * filesystem-extension path, prints in every way of `ACP_OUTPUT_WAYS`: once while the
 * extensions load (before the command begins) and once while messages go back and forth.
 *
 * The probe also lists the console functions of the runtime. One that is neither in the
 * table nor in `SILENT_CONSOLE_FUNCTIONS` fails the check by name, so a new Bun version
 * cannot bring a way to print that nobody looked at.
 *
 * It also checks that the program's runtime does not read a settings file of the folder it
 * starts in, and that the folder is as it was afterwards.
 *
 * What it does NOT prove: a binary the build host cannot run (the release cross-compiles
 * for macOS), a real editor, and `alert()`, which waits for a key on standard input.
 *
 * Never start `hapi` here with a word it does not know: that starts a session and a daemon.
 */
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { isBunCompiled } from "@/projectPath";
import { removeScratchDir } from "./selftest";

/** One way to print: a JavaScript statement that prints the text `m`. */
export type AcpOutputWay = {
  name: string;
  source: string;
  /**
   * The way writes to descriptor 1 itself, so only a moved descriptor diverts it. Where
   * `hapi acp` cannot restart (Windows), these stay open and are not checked.
   */
  needsMovedDescriptor?: true;
};

/** `console.*` rows: a new console function of the runtime must join them (or be silent). */
const CONSOLE_WAYS: AcpOutputWay[] = [
  { name: "console.log", source: "console.log(m)" },
  { name: "console.info", source: "console.info(m)" },
  { name: "console.debug", source: "console.debug(m)" },
  { name: "console.warn", source: "console.warn(m)" },
  { name: "console.error", source: "console.error(m)" },
  { name: "console.trace", source: "console.trace(m)" },
  { name: "console.dir", source: "console.dir({ m })" },
  { name: "console.dirxml", source: "console.dirxml(m)" },
  { name: "console.table", source: "console.table([{ m }])" },
  { name: "console.group", source: "console.group(m); console.groupEnd()" },
  {
    name: "console.groupCollapsed",
    source: "console.groupCollapsed(m); console.groupEnd()",
  },
  { name: "console.count", source: "console.count(m)" },
  { name: "console.timeEnd", source: "console.time(m); console.timeEnd(m)" },
  {
    name: "console.timeLog",
    source: 'console.time(m + "+"); console.timeLog(m + "+")',
  },
  { name: "console.assert", source: "console.assert(false, m)" },
  { name: "console.write", source: 'console.write?.(m + "\\n")' },
];

/** Console functions that print nothing of their own (a wrong label is a warning at most). */
const SILENT_CONSOLE_FUNCTIONS = new Set([
  "Console",
  "clear",
  "countReset",
  "groupEnd",
  "profile",
  "profileEnd",
  "record",
  "recordEnd",
  "screenshot",
  "takeHeapSnapshot",
  "time",
  "timeStamp",
]);

/** Every child below gets an explicit `env` (`secretEnvVars.test.ts` scans for one). */
export const ACP_OUTPUT_WAYS: AcpOutputWay[] = [
  ...CONSOLE_WAYS,
  { name: "node:console log", source: "nodeConsole.log(m)" },
  {
    name: "new Console(process.stdout)",
    source: "new nodeConsole.Console(process.stdout, process.stderr).log(m)",
  },
  {
    name: "process.stdout.write",
    source: 'process.stdout.write(m + "\\n")',
  },
  { name: "node:process stdout.write", source: 'proc.stdout.write(m + "\\n")' },
  { name: "process.emitWarning", source: "process.emitWarning(m)" },
  {
    name: "a worker thread's console.log",
    source:
      'new Worker("console.log(" + JSON.stringify(m) + ")", { eval: true })',
  },
  {
    name: "fs.writeSync(1)",
    source: 'fs.writeSync(1, m + "\\n")',
    needsMovedDescriptor: true,
  },
  {
    name: "fs.write(1)",
    source: 'fs.write(1, m + "\\n", () => {})',
    needsMovedDescriptor: true,
  },
  {
    name: "fs.writeFileSync(1)",
    source: 'fs.writeFileSync(1, m + "\\n")',
    needsMovedDescriptor: true,
  },
  {
    name: "fs.createWriteStream on descriptor 1",
    source:
      'fs.createWriteStream("", { fd: 1, autoClose: false }).write(m + "\\n")',
    needsMovedDescriptor: true,
  },
  {
    name: "Bun.write(Bun.stdout)",
    source: 'void Bun.write(Bun.stdout, m + "\\n")',
    needsMovedDescriptor: true,
  },
  {
    name: "Bun.stdout.writer()",
    source: 'const w = Bun.stdout.writer(); w.write(m + "\\n"); void w.flush()',
    needsMovedDescriptor: true,
  },
  {
    name: "a child: spawnSync, inherit",
    source: 'cp.spawnSync("/bin/echo", [m], { env: {}, stdio: "inherit" })',
    needsMovedDescriptor: true,
  },
  {
    name: "a child: execSync, inherit",
    source:
      'cp.execSync("/bin/echo \'" + m + "\'", { env: {}, stdio: "inherit" })',
    needsMovedDescriptor: true,
  },
  {
    name: "a child: spawn, descriptor 1",
    source: 'cp.spawn("/bin/echo", [m], { env: {}, stdio: ["ignore", 1, 2] })',
    needsMovedDescriptor: true,
  },
  {
    name: "a child: spawn, process.stdout",
    source:
      'cp.spawn("/bin/echo", [m], { env: {}, stdio: ["ignore", process.stdout, "ignore"] })',
    needsMovedDescriptor: true,
  },
  {
    name: "a child: Bun.spawn, inherit",
    source:
      'Bun.spawn(["/bin/echo", m], { env: {}, stdin: "ignore", stdout: "inherit", stderr: "inherit" })',
    needsMovedDescriptor: true,
  },
];

/** When the probe prints: while extensions load, and while messages go back and forth. */
export const ACP_OUTPUT_PHASES = ["before", "during"] as const;
export type AcpOutputPhase = (typeof ACP_OUTPUT_PHASES)[number];

const mark = (phase: AcpOutputPhase, way: string): string =>
  `@@${phase}|${way}@@`;

/** The probe extension's source. It learns `dir` from its own place. */
function probeSource(ways: AcpOutputWay[]): string {
  const rows = ways.map(
    w => `  ${JSON.stringify(w.name)}: m => { ${w.source}; },`
  );
  return `import fs from "node:fs";
import cp from "node:child_process";
import proc from "node:process";
import nodeConsole from "node:console";
import { Worker } from "node:worker_threads";

const dir = import.meta.dirname;
const WAYS = {
${rows.join("\n")}
};

function print(phase) {
  for (const [name, way] of Object.entries(WAYS)) {
    try {
      way("@@" + phase + "|" + name + "@@");
    } catch (error) {
      fs.appendFileSync(dir + "/threw", phase + " " + name + ": " + error + "\\n");
    }
  }
}

function consoleFunctions() {
  const names = new Set();
  for (let o = console; o && o !== Object.prototype; o = Object.getPrototypeOf(o)) {
    for (const key of Object.getOwnPropertyNames(o)) {
      if (key !== "constructor" && typeof console[key] === "function") names.add(key);
    }
  }
  return [...names];
}

export async function register() {
  fs.writeFileSync(dir + "/console.json", JSON.stringify(consoleFunctions()));
  print("before");
  const poll = setInterval(() => {
    if (!fs.existsSync(dir + "/print")) return;
    clearInterval(poll);
    print("during");
    fs.writeFileSync(dir + "/printed", "");
  }, 20);
  poll.unref();
}
`;
}

/** A scratch home for one `hapi acp`, and the environment that goes with it. */
export type AcpScratch = {
  home: string;
  /** A hidden folder directly in the home: any other place reads as a test instance. */
  hapiHome: string;
  cwd: string;
  env: Record<string, string>;
};

/** Makes the scratch home under `dir`. No hub answers at the address it names. */
export function makeAcpScratch(dir: string): AcpScratch {
  const home = join(dir, "home");
  const hapiHome = join(home, ".hapi-selftest");
  const cwd = join(dir, "project");
  const temp = join(dir, "tmp");
  for (const d of [home, hapiHome, cwd, temp]) {
    mkdirSync(d, { recursive: true });
  }
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "",
    HOME: home,
    USERPROFILE: home,
    HAPI_HOME: hapiHome,
    TMPDIR: temp,
    TEMP: temp,
    TMP: temp,
    CLI_API_TOKEN: "made-up-token",
    HAPI_SERVER_URL: "http://127.0.0.1:9",
  };
  const systemRoot = process.env.SystemRoot ?? process.env.SYSTEMROOT;
  if (process.platform === "win32" && systemRoot) env.SystemRoot = systemRoot;
  return { home, hapiHome, cwd, env };
}

/** Puts a filesystem extension into the scratch home and turns such extensions on. */
export function addAcpExtension(
  scratch: AcpScratch,
  name: string,
  files: { source?: string; manifest?: string }
): string {
  const dir = join(scratch.hapiHome, "extensions", name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "manifest.json"),
    files.manifest ??
      JSON.stringify({
        id: `selftest.${name}`,
        version: "1.0.0",
        apiVersion: "0.1.0",
        displayName: name,
        description: "",
        defaultEnabled: true,
        entryPoints: { cli: "./index.mjs" },
      })
  );
  if (files.source !== undefined) {
    writeFileSync(join(dir, "index.mjs"), files.source);
  }
  scratch.env.HAPI_FS_EXTENSIONS = "1";
  return dir;
}

/** Puts a settings file into the folder the program starts in; its runtime must not read it. */
export function addFolderSettings(scratch: AcpScratch): void {
  writeFileSync(
    join(scratch.cwd, "bunfig.toml"),
    'preload = ["./preload.ts"]\n'
  );
  writeFileSync(
    join(scratch.cwd, "preload.ts"),
    'console.log("a settings file of the folder was read");\n'
  );
}

/** The names in a folder and what its files hold, to be compared. */
function folderText(dir: string): string {
  const entries = readdirSync(dir, { withFileTypes: true }).map(entry => [
    entry.name,
    entry.isFile() ? readFileSync(join(dir, entry.name), "utf8") : "no file",
  ]);
  return JSON.stringify(entries.sort());
}

type JsonRpcId = string | number;
export type AcpExit = { code: number | null; signal: NodeJS.Signals | null };

/** The JSON-RPC 2.0 message on `line`, or null when the line is anything else. */
export function parseJsonRpcLine(line: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(line);
    if (value === null || typeof value !== "object") return null;
    const message = value as Record<string, unknown>;
    return message.jsonrpc === "2.0" ? message : null;
  } catch {
    return null;
  }
}

/** A made-up editor: `hapi acp` as a child process, and what came out of it. */
export type AcpEditor = {
  child: ChildProcess;
  /** The whole lines of standard output so far. */
  lines: string[];
  /** Standard output after the last newline. */
  rest: () => string;
  stderr: () => string;
  send: (message: Record<string, unknown>) => void;
  initialize: (id: JsonRpcId) => void;
  /** The answer with this id; rejects after `timeoutMs` or when the process ends first. */
  answer: (
    id: JsonRpcId,
    timeoutMs?: number
  ) => Promise<Record<string, unknown>>;
  /** Resolves once the process has ended and both outputs are read to their end. */
  exit: Promise<AcpExit>;
};

const ANSWER_TIMEOUT_MS = 60_000;

/** Starts `<command> acp` with the scratch home's environment and reads both outputs. */
export function startAcpEditor(
  command: string[],
  scratch: AcpScratch
): AcpEditor {
  const child = spawn(command[0], [...command.slice(1), "acp"], {
    cwd: scratch.cwd,
    env: scratch.env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  const lines: string[] = [];
  let rest = "";
  let errorText = "";
  let ended = false;
  const waiting = new Set<() => void>();
  const wake = (): void => {
    for (const look of [...waiting]) look();
  };

  // A child that is gone closes its input: the write error is not this editor's concern.
  child.stdin.on("error", () => {});
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (text: string) => {
    const parts = (rest + text).split("\n");
    rest = parts.pop() ?? "";
    lines.push(...parts);
    wake();
  });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (text: string) => {
    errorText += text;
  });
  const exit = new Promise<AcpExit>(resolve => {
    const finish = (result: AcpExit): void => {
      ended = true;
      wake();
      resolve(result);
    };
    child.on("error", error => {
      errorText += `the process did not start: ${error.message}\n`;
      finish({ code: null, signal: null });
    });
    child.on("close", (code, signal) => finish({ code, signal }));
  });

  const send = (message: Record<string, unknown>): void => {
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  };
  return {
    child,
    lines,
    rest: () => rest,
    stderr: () => errorText,
    send,
    initialize: id =>
      send({ id, method: "initialize", params: { protocolVersion: 1 } }),
    answer: (id, timeoutMs = ANSWER_TIMEOUT_MS) =>
      new Promise((resolve, reject) => {
        let read = 0;
        const fail = (why: string): void => {
          stop();
          reject(
            new Error(
              `no answer to request ${id}: ${why}; standard error ends with: ${errorText.slice(-1500)}`
            )
          );
        };
        const timer = setTimeout(
          () => fail(`none in ${timeoutMs} ms`),
          timeoutMs
        );
        const stop = (): void => {
          clearTimeout(timer);
          waiting.delete(look);
        };
        const look = (): void => {
          for (; read < lines.length; read++) {
            const message = parseJsonRpcLine(lines[read]);
            if (message && message.id === id && !("method" in message)) {
              stop();
              resolve(message);
              return;
            }
          }
          if (ended) fail("the process ended");
        };
        waiting.add(look);
        look();
      }),
    exit,
  };
}

/** What one run of the probe left behind, for `judgeAcpOutput`. */
export type AcpOutputRun = {
  lines: string[];
  rest: string;
  stderr: string;
  /** The ids the editor sent a request with. */
  asked: JsonRpcId[];
  exit: AcpExit;
  /** The console functions the runtime has, or null when the probe never ran. */
  consoleFunctions: string[] | null;
  /** The ways that threw instead of printing. */
  threw: string;
};

/** What is wrong with a run, one sentence each; empty when nothing is. */
export function judgeAcpOutput(
  ways: AcpOutputWay[],
  run: AcpOutputRun
): string[] {
  const wrong: string[] = [];
  if (run.consoleFunctions === null) {
    return [
      `the probe extension never ran; standard error: ${run.stderr.slice(-1500)}`,
    ];
  }
  const known = new Set(CONSOLE_WAYS.map(w => w.name.slice("console.".length)));
  for (const name of run.consoleFunctions) {
    if (!known.has(name) && !SILENT_CONSOLE_FUNCTIONS.has(name)) {
      wrong.push(
        `console.${name} is new in this runtime: add it to the table in selftestAcpOutput.ts, or to its silent functions`
      );
    }
  }

  const stray = run.lines.filter(line => parseJsonRpcLine(line) === null);
  if (run.rest !== "") stray.push(run.rest);
  const strayText = stray.join("\n");
  const when = { before: "before the command", during: "during messages" };
  for (const phase of ACP_OUTPUT_PHASES) {
    for (const way of ways) {
      const text = mark(phase, way.name);
      if (strayText.includes(text)) {
        wrong.push(
          `${way.name} (${when[phase]}) reached standard output, between the JSON-RPC lines`
        );
      } else if (!run.stderr.includes(text)) {
        wrong.push(
          `${way.name} (${when[phase]}) is lost: its text is not on standard error`
        );
      }
    }
  }
  // A stray line may carry more than the marked text (a table's frame, a stack).
  const unnamed = stray.filter(line => !line.includes("@@"));
  if (unnamed.length > 0) {
    wrong.push(
      `${unnamed.length} other lines on standard output are not JSON-RPC, the first: ${JSON.stringify(unnamed[0].slice(0, 200))}`
    );
  }
  if (run.threw !== "") wrong.push(`threw: ${run.threw.trim()}`);

  const answered = new Set(run.lines.map(l => parseJsonRpcLine(l)?.id));
  const open = run.asked.filter(id => !answered.has(id));
  if (open.length > 0) {
    wrong.push(
      `${open.length} of ${run.asked.length} requests were never answered`
    );
  }
  if (run.exit.code !== 0) {
    wrong.push(
      `the process ended with ${run.exit.signal ?? `exit code ${run.exit.code}`}, expected 0`
    );
  }
  return wrong;
}

const pause = (ms: number): Promise<void> =>
  new Promise(resolve => setTimeout(resolve, ms));

/** How long a text may take to arrive: a child or a worker prints after a while. */
const PRINT_TIMEOUT_MS = 20_000;

/**
 * Runs `<command> acp` with the probe and returns what is wrong; empty when nothing but
 * JSON-RPC reached standard output and every text is on standard error. `prepare` may
 * change the scratch home before the start.
 */
export async function checkAcpOutput(
  command: string[],
  options: {
    /** False where `hapi acp` cannot move the descriptor (Windows). */
    movedDescriptor: boolean;
    prepare?: (scratch: AcpScratch) => void;
  }
): Promise<{ wrong: string[]; ways: number; stderr: string }> {
  const ways = ACP_OUTPUT_WAYS.filter(
    w => options.movedDescriptor || !w.needsMovedDescriptor
  );
  const dir = mkdtempSync(join(tmpdir(), "hapi-acp-output-selftest-"));
  let editor: AcpEditor | null = null;
  try {
    const scratch = makeAcpScratch(dir);
    const probe = addAcpExtension(scratch, "probe", {
      source: probeSource(ways),
    });
    options.prepare?.(scratch);
    const folder = folderText(scratch.cwd);
    const read = (name: string): string | null => {
      const path = join(probe, name);
      return existsSync(path) ? readFileSync(path, "utf8") : null;
    };

    editor = startAcpEditor(command, scratch);
    const { lines, rest, stderr, initialize, answer, child } = editor;
    const asked: JsonRpcId[] = [];
    const ask = (): JsonRpcId => {
      const id = asked.length + 1;
      asked.push(id);
      initialize(id);
      return id;
    };
    let broken = "";
    try {
      await answer(ask());
      // Messages go back and forth while the probe prints.
      writeFileSync(join(probe, "print"), "");
      const giveUp = Date.now() + PRINT_TIMEOUT_MS;
      const texts = ACP_OUTPUT_PHASES.flatMap(p =>
        ways.map(w => mark(p, w.name))
      );
      const arrived = (): boolean => {
        const all = [stderr(), ...lines, rest()].join("\n");
        return read("printed") !== null && texts.every(t => all.includes(t));
      };
      while (Date.now() < giveUp && !arrived()) {
        ask();
        await pause(20);
      }
      await answer(ask());
    } catch (error) {
      broken = error instanceof Error ? error.message : String(error);
    }
    child.stdin?.end();
    const timer = setTimeout(() => child.kill("SIGKILL"), ANSWER_TIMEOUT_MS);
    const exit = await editor.exit;
    clearTimeout(timer);

    const listed = read("console.json");
    const wrong = judgeAcpOutput(ways, {
      lines,
      rest: rest(),
      stderr: stderr(),
      asked,
      exit,
      consoleFunctions:
        listed === null ? null : (JSON.parse(listed) as string[]),
      threw: read("threw") ?? "",
    });
    if (folderText(scratch.cwd) !== folder) {
      wrong.push("the folder it started in is not as it was");
    }
    if (broken !== "") wrong.unshift(broken);
    return { wrong, ways: ways.length, stderr: stderr() };
  } finally {
    editor?.child.kill("SIGKILL");
    await removeScratchDir(dir);
  }
}

/** Checks this binary; 0 when it holds, 1 when it does not, 2 when not compiled. */
export async function runAcpOutputSelftest(): Promise<number> {
  if (!isBunCompiled()) {
    console.error(
      "acp-output selftest: runs only inside a compiled hapi binary (it runs the binary itself)"
    );
    return 2;
  }
  const where = `${process.platform}-${process.arch}`;
  const movedDescriptor = process.platform !== "win32";
  const { wrong, ways } = await checkAcpOutput([process.execPath], {
    movedDescriptor,
    prepare: addFolderSettings,
  });
  if (wrong.length === 0) {
    const limit = movedDescriptor
      ? ""
      : "; writes to descriptor 1 and inherited children are not diverted here";
    console.log(
      `acp-output selftest: ok (${ways} ways to print, twice each, ${where}${limit})`
    );
    return 0;
  }
  console.error(`acp-output selftest: FAILED (${where}):`);
  for (const line of wrong) console.error(`  - ${line}`);
  return 1;
}
