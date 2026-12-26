// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Issue #7629: does a session's own process still live on this machine?
 *
 * THE RULE: only a proof ends a session, and the process is the proof, not the
 * window. The daemon begins every session with `--started-by` among its arguments
 * and with its tag and this instance's data folder in its environment, on every
 * launcher and on an install that keeps no windows. So
 *   - a living process with all three: the session LIVES, whatever a list, a
 *     window or a lost tmux socket file says (#4204);
 *   - none, all of them could be read, and the hub knows that the daemon began the
 *     session: it has ENDED;
 *   - anything else is not known. So is a session that a person began inside this
 *     one (`hapi codex`, `hapi "fix the bug"`): it goes on under the same tag,
 *     without `--started-by`.
 * What else a session starts inherits its tag and can outlive it, so the tag alone
 * is no proof of life (`tmux/sessionProcess.ts` tells those apart below a window).
 *
 * An environment holds secrets. `readMarks` is the one function that reads it: it
 * compares two names and hands out words of its own, never a value.
 */
import { readdir, readFile } from "node:fs/promises";
import { basename } from "node:path";
import { configuration } from "@/configuration";
import type { KnownSession } from "@/modules/common/rpcTypes";
import { isBunCompiled } from "@/projectPath";
import { isVanishedProcessError } from "@/tmux/TmuxManager";
import { isPossiblePid } from "@/utils/processIdentity";
import { normalizeHapiHome, parseProcStat } from "./orphanMcpReaper";

/** The longest one pass over the processes may take. */
export const PASS_LIMIT_MS = 5_000;

export interface OwnProcess {
  state: "lives" | "ended" | "unknown";
  /** In plain words, for the log. */
  why: string;
  /** `lives`: which process it is. */
  pid?: number;
  pidStartTime?: string;
  /** `unknown`: a process of another Hapimatic on this machine carries the tag. */
  elsewhere?: true;
  /** `unknown`: a person began one with this tag, and it may be the session. */
  byHand?: true;
  /** `unknown`: the pass took longer than its limit. */
  timedOut?: true;
}

/** The reads of /proc, off the main thread; a stand-in in tests. */
export interface ProcessReads {
  platform: NodeJS.Platform;
  /** The user whose processes count. */
  uid: number;
  /** The data folder of this instance. */
  home: string;
  /** The name this program is installed under, when it does not begin with "hapi". */
  program?: string;
  limitMs?: number;
  pids: () => Promise<string[]>;
  /** One file below /proc. */
  read: (path: string) => Promise<string>;
}

/** The real ones. */
export const PROC: ProcessReads = {
  platform: process.platform,
  uid: process.getuid?.() ?? -1,
  home: configuration.happyHomeDir,
  program: isBunCompiled() ? basename(process.execPath) : undefined,
  pids: async () => (await readdir("/proc")).filter(name => /^\d+$/.test(name)),
  read: path => readFile(`/proc/${path}`, "utf-8"),
};

/**
 * Reads whose last pass is over its limit and still hangs: a process that is
 * stuck in a lost network folder blocks whoever reads its arguments. No other
 * pass begins meanwhile, or each would hold one more of the few threads that read
 * files for the whole daemon.
 */
const hanging = new WeakSet<ProcessReads>();

/**
 * Never throws. Each call is a pass of its own, because an older one could say
 * "ended" of a process that has just begun. Whoever asks looks before and after
 * whether a start of the session is under way.
 */
export async function readSessionProcess(
  tag: string,
  known: Pick<KnownSession, "begunBy" | "pid">,
  io: ProcessReads = PROC
): Promise<OwnProcess> {
  if (io.platform !== "linux") {
    return { state: "unknown", why: "this system does not show it" };
  }
  const limitMs = io.limitMs ?? PASS_LIMIT_MS;
  const late: OwnProcess = {
    state: "unknown",
    timedOut: true,
    why: `the processes of this machine were not read within ${limitMs / 1000} s`,
  };
  if (hanging.has(io)) return late;
  let over = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const pass = onePass(tag, known, io, () => over)
    .catch(
      (error: unknown): OwnProcess => ({ state: "unknown", why: nameOf(error) })
    )
    .finally(() => hanging.delete(io));
  const limit = new Promise<OwnProcess>(resolve => {
    timer = setTimeout(() => {
      over = true;
      hanging.add(io);
      resolve(late);
    }, limitMs);
  });
  return await Promise.race([pass, limit]).finally(() => clearTimeout(timer));
}

async function onePass(
  tag: string,
  known: Pick<KnownSession, "begunBy" | "pid">,
  io: ProcessReads,
  isOver: () => boolean
): Promise<OwnProcess> {
  /** Why "none was found" proves nothing. */
  let blind: string | undefined;
  let elsewhere = false;
  let byHand: string | undefined;
  const own = isPossiblePid(known.pid) ? String(known.pid) : undefined;
  // The process the hub knows of comes first: mostly it is the session.
  const order = own === undefined ? [] : [own];
  try {
    for (const pid of await io.pids()) if (pid !== own) order.push(pid);
  } catch (error) {
    blind = nameOf(error);
  }
  for (const pid of order) {
    if (isOver()) break;
    /** Whether it may be a session's own process: yes, until it is read. */
    let begun = true;
    let typed = false;
    try {
      const args = await argumentsOf(io, pid);
      // Between its start and its first instruction it shows none.
      const none = args?.every(arg => arg === "") ?? false;
      if (args && !none) {
        begun = args.includes("--started-by");
        typed = !begun && beginsSession(args, io.program);
      }
      if (!begun && !typed && pid !== own) continue;
      const { uid, gone, memory } = await statusOf(io, pid);
      if (uid !== io.uid || gone) continue;
      if (none) {
        // A thread of the kernel, root's as this daemon may be, never shows any.
        if (memory) blind ??= `process ${pid} is just starting`;
        continue;
      }
      if (!args) {
        blind ??= `the arguments of process ${pid} cannot be read`;
        continue;
      }
      const marks = await readMarks(io, pid, tag);
      if (marks === "none yet") {
        if (begun || typed) blind ??= `process ${pid} is just starting`;
        continue;
      }
      // One without any tag: begun before #5083, when only the number told.
      const isIt = marks.tag === "its" || (marks.tag === "none" && begun);
      if (!isIt) continue;
      if (marks.home === "another") {
        elsewhere ||= marks.tag === "its";
        continue;
      }
      if (marks.tag === "none" && pid !== own) {
        if (own === undefined) blind ??= `process ${pid} carries no tag`;
        continue;
      }
      if (typed && pid !== own) {
        byHand ??= `process ${pid}, begun by a person, carries its tag`;
        continue;
      }
      const pidStartTime = await startOf(io, pid);
      const why = `its process ${pid} runs`;
      return { state: "lives", why, pid: Number(pid), pidStartTime };
    } catch (error) {
      if ((begun || typed) && !isVanishedProcessError(error)) {
        blind ??= nameOf(error);
      }
    }
  }
  if (elsewhere) {
    const why = "it runs under another Hapimatic on this machine";
    return { state: "unknown", elsewhere, why };
  }
  if (byHand) return { state: "unknown", byHand: true, why: byHand };
  if (blind) return { state: "unknown", why: blind };
  if (known.begunBy !== "daemon") {
    const why = "no process with its tag, but the daemon may not have begun it";
    return { state: "unknown", why };
  }
  return { state: "ended", why: "no process of it is left on this machine" };
}

/**
 * The commands that go on with no session under the tag they inherit (`acp` gives its
 * sessions tags of their own). Every other first word does: an agent's name, or a
 * prompt, so one that is missing here holds an end up and never invents one.
 */
export const NO_SESSION_COMMANDS: ReadonlySet<string> = new Set([
  ...["accounts", "acp", "api", "api-key-helper", "auth", "capabilities"],
  ...["companion", "connect", "daemon", "doctor", "ext", "federation"],
  ...["hook-forwarder", "instance-kind", "launcher", "mcp", "notify"],
  ...["security", "selftest", "server", "voice-engine"],
]);

/** Whether it is Hapimatic's own program (its name differs per instance, and an
 *  install can choose it) with a command that goes on with a session. */
function beginsSession(
  [program = "", command = ""]: string[],
  installedAs: string | undefined
): boolean {
  const name = basename(program);
  if (!name.startsWith("hapi") && name !== installedAs) return false;
  return !NO_SESSION_COMMANDS.has(command);
}

/** Null: they may not be read. A process that ended throws. */
async function argumentsOf(
  io: ProcessReads,
  pid: string
): Promise<string[] | null> {
  try {
    return (await io.read(`${pid}/cmdline`)).split("\0");
  } catch (error) {
    if (isVanishedProcessError(error)) throw error;
    return null;
  }
}

/** Whose it is, whether only its entry is left, and whether it has memory of its
 *  own. By its status, which names the user also where the folder shows as root's. */
async function statusOf(
  io: ProcessReads,
  pid: string
): Promise<{ uid: number; gone: boolean; memory: boolean }> {
  const status = await io.read(`${pid}/status`);
  const line = /^Uid:\s+(\d+)/m.exec(status);
  if (!line) throw new Error(`/proc/${pid}/status names no user`);
  return {
    uid: Number(line[1]),
    gone: /^State:\s+[ZX]/m.test(status),
    memory: /^VmSize:/m.test(status),
  };
}

/** The words for what an environment says. No value of it leaves this function. */
async function readMarks(
  io: ProcessReads,
  pid: string,
  tag: string
): Promise<
  { tag: "its" | "another" | "none"; home: "this" | "another" } | "none yet"
> {
  const entries = (await io.read(`${pid}/environ`)).split("\0");
  if (entries.every(entry => entry === "")) return "none yet";
  const valueOf = (name: string): string | undefined =>
    entries.find(entry => entry.startsWith(`${name}=`))?.slice(name.length + 1);
  const carried = valueOf("HAPI_SESSION_ID");
  const home = normalizeHapiHome(valueOf("HAPI_HOME"));
  return {
    tag: carried === tag ? "its" : carried ? "another" : "none",
    // Without one it counts as this instance's: a doubt must not read as "ended".
    home:
      home === null || home === normalizeHapiHome(io.home) ? "this" : "another",
  };
}

async function startOf(io: ProcessReads, pid: string): Promise<string> {
  const parsed = parseProcStat(await io.read(`${pid}/stat`));
  if (!parsed) throw new Error(`/proc/${pid}/stat cannot be understood`);
  return parsed.startTime;
}

/** A failed read by its code and path only. */
function nameOf(error: unknown): string {
  const { code, path } = (error ?? {}) as { code?: unknown; path?: unknown };
  if (typeof code === "string") {
    return `${typeof path === "string" ? path : "/proc"} cannot be read (${code})`;
  }
  return error instanceof Error ? error.message : "a read of /proc failed";
}
