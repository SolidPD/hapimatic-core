// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Issue #7623: a session that reached its task limit is on record.
 *
 * At its limit the kernel refuses a session's next process or thread and ends nothing, so
 * the session may hang or end without a word, and nobody would learn that an honest run
 * was refused. The daemon therefore looks every 2 s at the session scopes of its OWN
 * instance, in both slices they can stand in, and writes one warning and one error-log
 * entry for each scope that counts a refusal (`pids.events`), once for each scope and
 * daemon; a report the hub did not take is sent again at the next look. The hub puts one
 * line into that session's chat (`cliTaskLimitNotice.ts`). A session that dies, its scope
 * with it, before the next look is missed.
 *
 * The category is excluded from the release-health count
 * (`RELEASE_HEALTH_EXCLUDED_CATEGORIES`): a session's runaway is no fault of a release.
 */
import { readdirSync } from "node:fs";
import { DEFAULT_TMUX_SESSION_NAME } from "@/tmux/types";
import {
  instanceSliceFor,
  nodeSliceCgroupDir,
  resolveSessionSliceConfig,
  resolveUid,
  SESSION_SCOPE_PREFIX,
  TASKS_SLICE,
} from "@/tmux/sessionSlice";
import { logger } from "@/ui/logger";
import { readTextOrNull } from "./sessionCapacity";

export const SESSION_TASK_LIMIT_CATEGORY = "session-task-limit";

/** A session at its limit was seen to end within 1 to 10 s, so the 60 s tick is too slow. */
const LOOK_EVERY_MS = 2_000;

export interface TaskRefusalIo {
  /** The names in a directory; empty when it does not exist. */
  listDir: (path: string) => string[];
  readText: (path: string) => string | null;
}

const realIo: TaskRefusalIo = {
  listDir: path => {
    try {
      return readdirSync(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
  },
  readText: readTextOrNull,
};

/** The refusals `pids.events` counts (`max <n>`); 0 when it says nothing. */
function refusalCount(pidsEvents: string | null): number {
  return Number(/^max (\d+)$/m.exec(pidsEvents ?? "")?.[1] ?? 0);
}

/** The session tag in `hapimatic-session-<tag>-<nonce>.scope`. */
function sessionTagOf(scope: string): string {
  return scope
    .slice(SESSION_SCOPE_PREFIX.length)
    .replace(/-[A-Za-z0-9]*\.scope$/, "");
}

/** Build the check; the returned function is one look, and never throws. */
export function createTaskRefusalCheck(
  deps: {
    env?: NodeJS.ProcessEnv;
    uid?: number | null;
    cgroupRoot?: string;
    io?: TaskRefusalIo;
  } = {}
): () => void {
  const env = deps.env ?? process.env;
  const io = deps.io ?? realIo;
  const uid = resolveUid(deps.uid);
  const socketName = env.HAPI_TMUX_SESSION_NAME || DEFAULT_TMUX_SESSION_NAME;
  // With the slice switched off the config still names the default one, so scopes begun
  // before the switch are read too.
  const slices = [resolveSessionSliceConfig(env).slice, TASKS_SLICE].map(
    slice => instanceSliceFor(socketName, slice)
  );
  let reported = new Set<string>();
  // Of those, the ones whose report the hub did not take: the next look sends it again.
  const lost = new Set<string>();

  return () => {
    if (uid === null) return;
    try {
      const seen = new Set<string>();
      for (const slice of slices) {
        const dir = nodeSliceCgroupDir(
          deps.cgroupRoot ?? "/sys/fs/cgroup",
          uid,
          slice
        );
        for (const scope of io.listDir(dir)) {
          if (!scope.startsWith(SESSION_SCOPE_PREFIX)) continue;
          if (!scope.endsWith(".scope")) continue;
          const read = (file: string): string | null =>
            io.readText(`${dir}/${scope}/${file}`)?.trim() ?? null;
          const refused = refusalCount(read("pids.events"));
          if (refused === 0) continue;
          seen.add(scope);
          const again = lost.delete(scope);
          if (reported.has(scope) && !again) continue;
          const tag = sessionTagOf(scope);
          const limit = read("pids.max");
          const peak = read("pids.peak");
          reported.add(scope);
          const line = `Session ${tag} was refused ${refused} new process(es) or thread(s) (its limit ${limit ?? "unknown"}, highest count ${peak ?? "unknown"})`;
          if (!again) logger.warn(`[DAEMON RUN] ${line} (#7623)`);
          logger.reportCaught(new Error(line), {
            category: SESSION_TASK_LIMIT_CATEGORY,
            severity: "error",
            sessionId: tag,
            context: JSON.stringify({ scope, limit, peak, refused }),
            onLost: () => lost.add(scope),
          });
        }
      }
      // Scopes that are gone are forgotten, so the list stays as short as the machine's.
      reported = seen;
      for (const scope of lost) if (!seen.has(scope)) lost.delete(scope);
    } catch (error) {
      logger.debug(
        `[DAEMON RUN] could not read the session scopes for refused starts: ${error}`
      );
    }
  };
}

/** Start the look at its own pace, for the daemon's life; it keeps no process alive. */
export function startTaskRefusalLook(
  deps: Parameters<typeof createTaskRefusalCheck>[0] = {}
): void {
  setInterval(createTaskRefusalCheck(deps), LOOK_EVERY_MS).unref();
}
