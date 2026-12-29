// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Plays a text that a session types into its shell against a made-up hub
 * (#7850). Every value in it is made up and new for each play.
 */
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { testScratchRoot } from "./scratchRoot";

/** The play reads `/proc`, so its rows run on Linux alone. */
export const canPlayShellText = process.platform === "linux";

/** For a row that plays: several shells, on a machine that may be busy. */
export const PLAY_ROW_MS = 60_000;

export type MadeUpHub = "answers" | "refuses" | "gone";

export interface ShellTextPlay {
  /** Each call as the hub received it, with the made-up values named. */
  asked: string[];
  /** How often the private part of the hand-over did not hold, a `_hapi_` file
   *  that was left with a value counted in: 0 is right. */
  open: number;
  /** Whether a made-up value stands in what the text printed. */
  printed: boolean;
  /** What the text printed for the session to read (stdout). */
  out: string;
  exitCode: number;
}

/** A session in the made-up hub's list. In a tag, "<tag>" stands for this run's. */
export interface ListedSession {
  id: string;
  tag: string;
  active: boolean;
  metadata: unknown;
  /** Its guard file is still there. */
  guarded?: boolean;
}

/** What the made-up hub lists: this run, two ended ones, and five to leave alone. */
function madeUpSessions(): ListedSession[] {
  const mine = { scheduleId: "schedule-1" };
  return [
    { id: "id-me", tag: "<tag>", active: true, metadata: mine },
    { id: "id-ended-1", tag: "<tag>-1", active: false, metadata: mine },
    {
      id: "id-ended-2",
      tag: "<tag>-2",
      active: false,
      metadata: { ...mine, name: 'it\'s "odd" \\ \n 100% ü' },
    },
    { id: "id-active", tag: "<tag>-3", active: true, metadata: mine },
    { id: "id-other", tag: "<tag>-4", active: false, metadata: null },
    // Ended, but its guard file is still there: it is wrapping up.
    {
      id: "id-guarded",
      tag: "<tag>-6",
      active: false,
      metadata: mine,
      guarded: true,
    },
    // Ended, and begun while the job was meant to run once (#7938).
    {
      id: "id-kept",
      tag: "<tag>-7",
      active: false,
      metadata: { ...mine, scheduleKind: "at" },
    },
    {
      id: "id-other-job",
      tag: "<tag>-5",
      active: false,
      metadata: { scheduleId: "schedule-2" },
    },
  ];
}

function openPlaces(values: string[]): number {
  let found = 0;
  for (const pid of readdirSync("/proc")) {
    if (!/^\d+$/.test(pid) || Number(pid) === process.pid) continue;
    try {
      const line = readFileSync(`/proc/${pid}/cmdline`, "utf8");
      if (values.some(value => line.includes(value))) found++;
    } catch {
      // The process has ended since the listing.
    }
  }
  return found;
}

/** A stand-in for each program that a text names. It notes a value it is given
 *  and becomes the program, so a program that ends at once is seen too. */
function standIns(text: string, home: string, values: string[]): string {
  const bin = join(home, "bin");
  mkdirSync(bin);
  const names = new Set(["curl", "jq", ...(text.match(/[\w-]+/g) ?? [])]);
  for (const name of names) {
    const real = Bun.which(name);
    if (!real) continue;
    const given = values.map(value => `*${value}*`).join("|");
    writeFileSync(
      join(bin, name),
      `#!/bin/bash\ncase "$*" in ${given}) echo >> "${home}/seen" ;; esac\nexec "${real}" "$@"\n`,
      { mode: 0o755 }
    );
  }
  return bin;
}

export async function playShellText(
  text: string,
  options: {
    hub?: MadeUpHub;
    env?: Record<string, string>;
    sessions?: ListedSession[];
  } = {}
): Promise<ShellTextPlay> {
  const hub = options.hub ?? "answers";
  const access = `made-up-access-${randomUUID()}:default`;
  const shortLived = `made-up-short-${randomUUID()}`;
  const tag = `tag-${randomUUID()}`;
  const named = (s: string): string =>
    s
      .replaceAll(access, "<access>")
      .replaceAll(shortLived, "<short>")
      .replaceAll(tag, "<tag>");
  const listed = (options.sessions ?? madeUpSessions()).map(session => ({
    ...session,
    tag: session.tag.replace("<tag>", tag),
  }));
  const asked: string[] = [];
  let open = 0;

  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const { pathname } = new URL(request.url);
      const body = await request.text();
      // The caller waits for its answer now, so it is still there to look at.
      open += openPlaces([access, shortLived]);
      const auth = request.headers.get("authorization");
      const type = request.headers.get("content-type");
      asked.push(
        named(
          [request.method, pathname, `type=${type}`, `auth=${auth}`, body].join(
            " "
          )
        )
      );
      if (hub === "refuses") {
        return Response.json({ error: "Invalid token" }, { status: 401 });
      }
      if (pathname === "/api/auth") return Response.json({ token: shortLived });
      if (pathname === "/api/sessions") {
        return Response.json({
          sessions: listed.map(({ guarded: _, ...session }) => session),
        });
      }
      return Response.json({ ok: true });
    },
  });

  const home = mkdtempSync(join(testScratchRoot(), "shell-text-"));
  writeFileSync(
    join(home, "settings.json"),
    JSON.stringify({ cliApiToken: access }),
    { mode: 0o600 }
  );
  try {
    // Port 9 (discard) stands for a hub that is not there.
    const port = hub === "gone" ? 9 : server.port;
    // The files that a text names lie in the play's own folder, not beside a real run's.
    for (const { guarded, tag: name } of listed) {
      if (guarded) writeFileSync(join(home, `_hapi_task_done_${name}`), "");
    }
    const bin = standIns(text, home, [access, shortLived]);
    const own = text
      .replaceAll("/tmp/_hapi_", join(home, "_hapi_"))
      .replace(/(?:\/usr)?\/bin\/(?=[\w-]+ )/g, `${bin}/`);
    const shell = Bun.spawn(["bash", "-c", own], {
      env: {
        PATH: `${bin}:${process.env.PATH ?? "/usr/bin:/bin"}`,
        HOME: home,
        HAPI_HOME: home,
        HAPI_SESSION_ID: tag,
        HAPI_SERVER_URL: `http://127.0.0.1:${port}`,
        ...Object.fromEntries(
          Object.entries(options.env ?? {}).map(([name, value]) => [
            name,
            value.replaceAll("<access>", access),
          ])
        ),
      },
      stdout: "pipe",
      stderr: "pipe",
      timeout: 20_000,
    });
    const [out, err, exitCode] = await Promise.all([
      new Response(shell.stdout).text(),
      new Response(shell.stderr).text(),
      shell.exited,
    ]);
    for (const file of readdirSync(home)) {
      if (file === "settings.json" || !file.startsWith("_hapi_")) continue;
      const kept = readFileSync(join(home, file), "utf8");
      if ([access, shortLived].some(value => kept.includes(value))) open++;
    }
    if (existsSync(join(home, "seen"))) {
      open += readFileSync(join(home, "seen"), "utf8").length;
    }
    const printed = [access, shortLived].some(v => (out + err).includes(v));
    return { asked, open, printed, out: named(out), exitCode };
  } finally {
    await server.stop(true);
    rmSync(home, { recursive: true, force: true });
  }
}
