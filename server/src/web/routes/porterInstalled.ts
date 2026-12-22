// SPDX-License-Identifier: AGPL-3.0-only
import { Hono } from "hono";
import { readFile, readdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { extname, join, relative, sep } from "node:path";
import type { WebAppEnv } from "../middleware/auth";
import {
  HOOK_SCRIPT_EXTENSIONS,
  resolveClaudeConfigDir,
  validateHookRegistration,
  listSettingsHookRegistrations,
  collectHookFiles,
  type RegisteredHook,
} from "../../porter/hookRegistrationValidator";
import {
  assertContained,
  PathEscapeError,
} from "../../porter/archiveContainment";
import {
  resolveHostConfigPath,
  type ImportResult,
} from "../../porter/importArchive";
import {
  readDestination,
  type DestinationRead,
} from "../../porter/regularFile";
import type { PorterLastImportBox } from "./porterImport";
import { DEFAULT_NAMESPACE } from "../../utils/accessToken";
import {
  isSafeMachinePath,
  machinePathPrefixDenial,
} from "../../utils/pathSecurity";
import { defineCapability } from "@hapi/protocol";
import { credentialPathPart } from "@hapi/protocol/porter";
import { cataloged } from "../../capabilities/cataloged";

/**
 * Configuration Porter installed-state read surface (issue #2343, epic #2339
 * Sub D, Task 11). Consumer: #2344 R1's four tabs.
 *
 * `GET /porter/installed` — returns the currently-installed skills, agents, and
 * hooks read from `CLAUDE_CONFIG_DIR || ~/.claude` (resolution per Task 5). For
 * hooks it reports BOTH halves (files on disk + settings.json registrations)
 * plus the orphan states from Task 5's bidirectional validator.
 *
 * 🔴 The MCP-servers tab uses the EXISTING `GET /api/mcp-status`
 * (`server/src/web/server.ts:1094`; on-demand refresh at `:1141`) — it is
 * deliberately NOT duplicated here. (#3546 fixed the stale `server.ts:702`
 * citation, a #2343-era listing-route note.)
 *
 * 🔴 The MOUNT POSITION is the auth mechanism (like `createPorterKeyRoutes`,
 * #2341): no inline auth; mount AFTER the global JWT gate.
 *
 * Both routes answer only the full token's own namespace (#7510). The server
 * strips a namespace suffix from its token (`config/cliApiToken.ts`), so that
 * namespace is always {@link DEFAULT_NAMESPACE}. This view shows the files of
 * the instance's one owner, so any other namespace gets a bare 403. Behind the
 * gate a namespace is always set; only a direct test has none.
 */

/** Top-level entry names of a `~/.claude/<dimension>` directory (files + dirs). */
async function listDimensionEntries(dir: string): Promise<string[]> {
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    return entries
      .filter(e => !e.name.startsWith("."))
      .map(e => e.name)
      .sort();
  } catch {
    return []; // dimension dir absent — nothing installed
  }
}

interface InstalledPlugins {
  marketplaces: { name: string; source: string }[];
  plugins: { name: string; marketplace?: string; version?: string }[];
}

/**
 * Best-effort read of the LIVE installed-plugin descriptor from
 * `~/.claude/plugins/{known_marketplaces,installed_plugins}.json` (F12). This is
 * the actual installed-plugin state — the porter does NOT execute plugin installs
 * (that is #2465), so the plan's remediation commands, not this surface, describe
 * what an import WOULD add. Any parse failure yields empty lists.
 */
async function readInstalledPlugins(
  claudeDir: string
): Promise<InstalledPlugins> {
  const pluginsDir = join(claudeDir, "plugins");
  const out: InstalledPlugins = { marketplaces: [], plugins: [] };

  try {
    const raw = JSON.parse(
      await readFile(join(pluginsDir, "known_marketplaces.json"), "utf-8")
    );
    const source = Array.isArray(raw) ? raw : (raw?.marketplaces ?? raw);
    if (source && typeof source === "object") {
      for (const [key, value] of Object.entries(source)) {
        const name =
          typeof (value as { name?: unknown })?.name === "string"
            ? (value as { name: string }).name
            : key;
        const src = (value as { source?: unknown })?.source;
        out.marketplaces.push({
          name,
          source: typeof src === "string" ? src : "",
        });
      }
    }
  } catch {
    // no marketplaces file — leave empty
  }

  try {
    const raw = JSON.parse(
      await readFile(join(pluginsDir, "installed_plugins.json"), "utf-8")
    );
    const source = Array.isArray(raw) ? raw : (raw?.plugins ?? raw);
    if (Array.isArray(source)) {
      for (const p of source) {
        const name = (p as { name?: unknown })?.name;
        if (typeof name === "string") {
          out.plugins.push({
            name,
            marketplace:
              typeof (p as { marketplace?: unknown }).marketplace === "string"
                ? (p as { marketplace: string }).marketplace
                : undefined,
            version:
              typeof (p as { version?: unknown }).version === "string"
                ? (p as { version: string }).version
                : undefined,
          });
        }
      }
    } else if (source && typeof source === "object") {
      for (const [key, value] of Object.entries(source)) {
        out.plugins.push({
          name: key,
          marketplace:
            typeof (value as { marketplace?: unknown })?.marketplace ===
            "string"
              ? (value as { marketplace: string }).marketplace
              : undefined,
          version:
            typeof (value as { version?: unknown })?.version === "string"
              ? (value as { version: string }).version
              : undefined,
        });
      }
    }
  } catch {
    // no installed-plugins file — leave empty
  }

  return out;
}

export interface InstalledConfigResponse {
  claudeDir: string;
  skills: string[];
  agents: string[];
  hooks: {
    files: string[];
    registrations: RegisteredHook[];
    orphanFiles: string[];
    orphanRegistrations: string[];
  };
  plugins: InstalledPlugins;
  /**
   * #3590 (K6/D7): the last import's {@link ImportResult} (incl. `parity`) — the
   * "CLI equivalent" of the commit response, exposed here because the commit
   * response is otherwise ephemeral. In-memory only: `null` on a fresh server
   * (never imported) and after any restart.
   */
  lastImport?: ImportResult | null;
}

/**
 * Content-read surface (issue #3116). The Configuration page's preview pane
 * reads ONE installed file's text via `GET /porter/content?dimension&name`.
 *
 * 🔴 SECURITY: this is a file-read surface on the instance server. The endpoint
 * takes a `dimension` + a `name`, NEVER a raw client path: the server builds the
 * candidate from a TRUSTED root (`resolveClaudeConfigDir()` + dimension) plus the
 * validated name, so the attack surface is a name, not a full path.
 * {@link assertContained} first rejects a `..` segment / absolute / NUL / empty
 * name, asserts a `root + sep` prefix, and runs the {@link isSafeMachinePath}
 * denylist on the path as written.
 *
 * Then ONE rule ({@link resolveServedConfigFile}, #7510) judges the file the name
 * REALLY leads to, for every read, whether or not a link is on the way and
 * whether or not the tab folder is itself a link:
 *   1. The asked name, before the disk. A credential name
 *      ({@link credentialPathPart}) is refused, and so is a name its tab never
 *      lists: a hook name that does not end like a hook script, an agent name with
 *      a folder in it or a leading dot. Before the disk, so the answer is the same
 *      whether the file exists or not.
 *   2. The real place, when a link below the config folder led there. A
 *      credential name anywhere in the real path is refused. Outside the tab
 *      folder the whole {@link isSafeMachinePath} denylist applies; inside a
 *      linked tab folder only its system prefixes do, because a tab folder kept
 *      below `~/.config` is an ordinary layout.
 *   3. The type. Every file, linked or not, must be by its real name of a type its
 *      tab shows ({@link SHOWN_EXTENSIONS}): Markdown for skills and agents, script
 *      files for hooks. This closed list is the heart of the rule, because no list
 *      of credential places can ever be complete.
 *   4. The same file. This instance's own login and settings files are refused by
 *      device and inode, whatever name they have here. They are only `stat`ed.
 *
 * 🔓 Links stay followed (issue #3145, Option A): 9 of 77 skills are
 * operator-created symlinks into `~/projects/*`, and refusing them all made the
 * preview pane useless. Why that is acceptable: (i) single-tenant trust boundary:
 * the server runs as the operator reading the operator's own files, so the threat
 * is accidental self-exposure, not a foreign principal; (ii) an import cannot
 * bring a symlink in (`archiveContainment.ts` rejects link members); (iii) the
 * read is one named file, never a listing.
 *
 * RESIDUAL RISK (accepted, must stay documented): a secret written inside an
 * ordinary file of one of these types can still be shown, for example a
 * `secrets.md` or a `settings.py` in a linked project. An optional
 * `followableRoots` allowlist is the recorded future hardening.
 *
 * Last, the content guards: a ~1 MB size cap and a NUL-byte binary guard, so the
 * pane never streams a huge or binary blob as text.
 *
 * ⚠️ Known limitation (documented, do NOT remove the check): `isSafeMachinePath`
 * denylists any path segment named `.config` (`pathSecurity.ts`), so a
 * `CLAUDE_CONFIG_DIR` under `~/.config/...` would 403 every read, and a link whose
 * real target sits under a `.config` segment outside its tab folder is refused.
 * That is a deliberate denylist, not a bug: the fix is the config-dir location,
 * never removing the guard.
 */
const MAX_CONTENT_BYTES = 1024 * 1024;

/** File dimensions whose content is read straight off disk (MCP is special-cased). */
type FileDimension = "skills" | "hooks" | "agents";

/** JSON error slug per refusal status. */
const STATUS_ERROR: Record<400 | 403 | 404, string> = {
  400: "bad-request",
  403: "forbidden",
  404: "not-found",
};

/** The file types each tab shows (step 3 of the rule above). */
const MARKDOWN_EXTENSIONS: ReadonlySet<string> = new Set([
  ".md",
  ".markdown",
  ".mdc",
]);
const SHOWN_EXTENSIONS: Record<FileDimension, ReadonlySet<string>> = {
  skills: MARKDOWN_EXTENSIONS,
  agents: MARKDOWN_EXTENSIONS,
  hooks: HOOK_SCRIPT_EXTENSIONS,
};

/** `realpath`, or null when nothing is there (a link loop counts as nothing). */
async function realpathOrNull(path: string): Promise<string | null> {
  try {
    return await realpath(path);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR" || code === "ELOOP") {
      return null;
    }
    throw err;
  }
}

/**
 * Decide whether a tab may show `name`, and return the REAL path to read. The
 * rule and its reasons are in the note above {@link MAX_CONTENT_BYTES}, with the
 * same step numbers. A refusal is a status, which the caller maps straight to an
 * HTTP code; any other disk error (no permission, a name too long) is thrown:
 *  - 400: a malformed name (`..`, absolute, NUL, empty), or the tab folder itself.
 *  - 403: a held-back file. The answer never names a path.
 *  - 404: nothing there, or a link loop.
 */
async function resolveServedConfigFile(opts: {
  claudeDir: string;
  dimension: FileDimension;
  name: string;
  /** Login and settings files, refused under any name (step 4). Only `stat`ed. */
  heldBackFiles: readonly string[];
}): Promise<
  { ok: true; realPath: string } | { ok: false; status: 400 | 403 | 404 }
> {
  const { claudeDir, dimension } = opts;
  const forbidden = { ok: false, status: 403 } as const;
  const { root, relativeName } = fileDimensionTarget(
    dimension,
    claudeDir,
    opts.name
  );

  // Lexical containment (reuses archiveContainment's battle-tested
  // reject-`..`/absolute/NUL → resolve → `root + sep` prefix → denylist chain).
  let lexical: string;
  try {
    lexical = assertContained(root, relativeName);
  } catch (err) {
    if (err instanceof PathEscapeError) {
      const r = err.reason;
      const malformed =
        r.includes("NUL") ||
        r.includes("empty") ||
        r.includes("absolute") ||
        r.includes("'..' segment");
      return { ok: false, status: malformed ? 400 : 403 };
    }
    return { ok: false, status: 400 };
  }

  // Step 1: the asked name, before the disk.
  const asked = relative(root, lexical);
  if (credentialPathPart(asked) !== null) return forbidden;
  if (
    dimension === "agents" &&
    (asked.includes(sep) || asked.startsWith("."))
  ) {
    return forbidden;
  }
  if (
    dimension === "hooks" &&
    asked !== "" &&
    !SHOWN_EXTENSIONS.hooks.has(extname(asked).toLowerCase())
  ) {
    return forbidden;
  }

  const realConfigDir = await realpathOrNull(claudeDir);
  const realRoot = await realpathOrNull(root);
  const realPath = await realpathOrNull(lexical);
  if (realConfigDir === null || realRoot === null || realPath === null) {
    return { ok: false, status: 404 };
  }
  // The tab folder itself (e.g. name="./") is a directory read: malformed.
  if (realPath === realRoot) return { ok: false, status: 400 };

  // Step 2: the real place, when a link below the config folder led there.
  const direct = realPath === join(realConfigDir, dimension, asked);
  if (!direct) {
    if (credentialPathPart(realPath) !== null) return forbidden;
    const denied = realPath.startsWith(realRoot + sep)
      ? machinePathPrefixDenial(realPath) !== null
      : !isSafeMachinePath(realPath);
    if (denied) return forbidden;
  }

  // Step 3: the type, for every file: only what the tab shows.
  if (!SHOWN_EXTENSIONS[dimension].has(extname(realPath).toLowerCase())) {
    return forbidden;
  }

  // `bigint`: above 2^53 two different inode numbers can compare equal.
  const st = await stat(realPath, { bigint: true }).catch(() => null);
  if (st === null) return { ok: false, status: 404 };

  // Step 4: never a login or settings file, whatever name it has here.
  for (const heldBack of opts.heldBackFiles) {
    const held = await stat(heldBack, { bigint: true }).catch(() => null);
    if (held !== null && held.dev === st.dev && held.ino === st.ino) {
      return forbidden;
    }
  }
  return { ok: true, realPath };
}

/** The dimension root + per-dimension leaf resolution for a file read. */
function fileDimensionTarget(
  dimension: FileDimension,
  claudeDir: string,
  name: string
): { root: string; relativeName: string } {
  switch (dimension) {
    case "skills":
      // Skills enumerate as bare DIRECTORY names (`listDimensionEntries`); the
      // readable content file is `<name>/SKILL.md`.
      return {
        root: join(claudeDir, "skills"),
        relativeName: join(name, "SKILL.md"),
      };
    case "hooks":
      // Hooks accept MULTI-SEGMENT relative names (subdir scripts like `lib/x.py`);
      // the client sends the hooks-root-relative path.
      return { root: join(claudeDir, "hooks"), relativeName: name };
    case "agents":
      // Agents are plain files (`bot.md`), read as-is.
      return { root: join(claudeDir, "agents"), relativeName: name };
  }
}

/** #3546 read-back redaction placeholder — a fixed marker, never a real value. */
const REDACTED_VALUE = "••••••••";

/**
 * #3546 (R9 / ADR-0006 §Security): redact credential-bearing VALUES from an MCP
 * stanza before it is read back over `GET /porter/content?dimension=mcp`. Keeps
 * every KEY NAME and the non-secret structure (command/args/type — the review
 * value) but replaces each `env` value, each `headers` value, and the `url` with a
 * fixed placeholder — the three fields that carry MCP secrets (a `__url__`-slot
 * credential lives in `url`). Positional `args` secrets cannot be pinpointed
 * without the export-time manifest (this route reads the live `~/.claude.json`,
 * which carries no slot metadata) and are the documented residual accepted under
 * #2600 for this operator-only, JWT-gated surface.
 */
function redactMcpStanza(server: unknown): unknown {
  if (typeof server !== "object" || server === null) return server;
  const s: Record<string, unknown> = { ...(server as Record<string, unknown>) };
  for (const field of ["env", "headers"] as const) {
    const val = s[field];
    if (val && typeof val === "object" && !Array.isArray(val)) {
      s[field] = Object.fromEntries(
        Object.keys(val as Record<string, unknown>).map(k => [
          k,
          REDACTED_VALUE,
        ])
      );
    }
  }
  if (typeof s.url === "string") s.url = REDACTED_VALUE;
  return s;
}

export function createPorterInstalledRoutes(opts?: {
  /** Override the config root (for tests). Defaults to `CLAUDE_CONFIG_DIR || ~/.claude`. */
  claudeDir?: string;
  /**
   * Override the host `.claude.json` path for the MCP dimension (for tests).
   * Resolved via `resolveHostConfigPath` (#2620/#1551 precedence) otherwise.
   */
  hostConfigPath?: string;
  /** #3590 (K6/D7): shared last-import box; exposes `lastImport` on the response. */
  lastImport?: PorterLastImportBox;
}): Hono<WebAppEnv> {
  const app = new Hono<WebAppEnv>();

  app.get(
    "/porter/installed",
    cataloged(
      defineCapability({
        id: "porter.list-installed",
        domain: "porter",
        surface: "rest",
        description:
          "List the host's installed Claude config inventory (skills, agents, hooks, plugins, registrations) — names and validation status, no secrets.",
        whenToUse:
          "When the user reviews what config is installed on this node.",
        invocation: {
          kind: "rest",
          method: "GET",
          path: "/api/porter/installed",
        },
        auth: "jwt",
        riskTier: "readonly",
        availability: { scope: "operator" },
      })
    ),
    async c => {
      const ns = c.get("namespace");
      if (ns !== undefined && ns !== DEFAULT_NAMESPACE) {
        return c.json({ error: STATUS_ERROR[403] }, 403);
      }
      const claudeDir = opts?.claudeDir ?? resolveClaudeConfigDir();

      const [skills, agents, files, registrations, validation, plugins] =
        await Promise.all([
          listDimensionEntries(join(claudeDir, "skills")),
          listDimensionEntries(join(claudeDir, "agents")),
          collectHookFiles(join(claudeDir, "hooks")),
          listSettingsHookRegistrations(claudeDir),
          validateHookRegistration(claudeDir),
          readInstalledPlugins(claudeDir),
        ]);

      const response: InstalledConfigResponse = {
        claudeDir,
        skills,
        agents,
        hooks: {
          files,
          registrations,
          orphanFiles: validation.orphanFiles,
          orphanRegistrations: validation.orphanRegistrations,
        },
        plugins,
        lastImport: opts?.lastImport?.current ?? null,
      };
      return c.json(response);
    }
  );

  // GET /porter/content?dimension=<skills|hooks|agents|mcp>&name=<item> (#3116).
  // The Configuration page's preview pane reads ONE installed file's text. See the
  // note above `MAX_CONTENT_BYTES` for what it may show and why.
  app.get(
    "/porter/content",
    cataloged(
      defineCapability({
        id: "porter.get-content",
        domain: "porter",
        surface: "rest",
        description:
          "Return the content of one installed config leaf (a single named MCP stanza, skill, agent or hook); never the whole ~/.claude.json.",
        whenToUse:
          "When the user inspects one installed config item's contents.",
        invocation: {
          kind: "rest",
          method: "GET",
          path: "/api/porter/content",
        },
        auth: "jwt",
        riskTier: "mutating",
        availability: { scope: "operator" },
      })
    ),
    async c => {
      const ns = c.get("namespace");
      if (ns !== undefined && ns !== DEFAULT_NAMESPACE) {
        return c.json({ error: STATUS_ERROR[403] }, 403);
      }
      const dimension = c.req.query("dimension");
      const name = c.req.query("name");

      if (typeof name !== "string" || name.length === 0) {
        return c.json({ error: "missing-name" }, 400);
      }
      // A bare `.`/`..` never names a readable leaf; reject before path building.
      if (name === "." || name === "..") {
        return c.json({ error: STATUS_ERROR[400] }, 400);
      }

      const claudeDir = opts?.claudeDir ?? resolveClaudeConfigDir();

      // MCP dimension (#3116 Task 3): extract ONLY the requested server's stanza
      // from `~/.claude.json` — NEVER the whole file (it holds OAuth tokens).
      if (dimension === "mcp") {
        const hostConfigPath = resolveHostConfigPath(
          opts?.hostConfigPath,
          opts?.claudeDir
        );
        let raw: string;
        try {
          raw = await readFile(hostConfigPath, "utf-8");
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === "ENOENT") {
            return c.json({ error: STATUS_ERROR[404] }, 404); // host file absent
          }
          return c.json({ error: "read-failed" }, 500);
        }
        let config: Record<string, unknown>;
        try {
          config = JSON.parse(raw) as Record<string, unknown>;
        } catch {
          return c.json({ error: "invalid-config" }, 500);
        }
        const servers = (config.mcpServers ?? {}) as Record<string, unknown>;
        // Own-property lookup ONLY — a bare `servers[name]` with name="__proto__"
        // / "constructor" would return inherited junk, never an own stanza.
        if (!Object.hasOwn(servers, name)) {
          return c.json({ error: STATUS_ERROR[404] }, 404);
        }
        // #3546 (R9 / ADR-0006): redact credential VALUES (env / headers / url)
        // before read-back — keep the key names + structure for review, never
        // return a secret value in plaintext.
        const stanza = JSON.stringify(redactMcpStanza(servers[name]), null, 2);
        return c.json({ path: hostConfigPath, content: stanza });
      }

      if (
        dimension !== "skills" &&
        dimension !== "hooks" &&
        dimension !== "agents"
      ) {
        return c.json({ error: "unknown-dimension" }, 400);
      }

      const resolved = await resolveServedConfigFile({
        claudeDir,
        dimension,
        name,
        heldBackFiles: [
          resolveHostConfigPath(opts?.hostConfigPath, opts?.claudeDir),
          join(homedir(), ".claude.json"),
          // The default folder too: another one than `claudeDir` on a server with
          // CLAUDE_CONFIG_DIR set.
          ...[claudeDir, join(homedir(), ".claude")].flatMap(dir => [
            join(dir, ".credentials.json"),
            join(dir, "settings.json"),
            join(dir, "settings.local.json"),
          ]),
        ],
      });
      if (!resolved.ok) {
        // Every refusal is the bare status slug: no path, no target.
        return c.json(
          { error: STATUS_ERROR[resolved.status] },
          resolved.status
        );
      }

      // Size + binary guards (never stream a huge or binary blob as text).
      let st;
      try {
        st = await stat(resolved.realPath);
      } catch {
        return c.json({ error: STATUS_ERROR[404] }, 404);
      }
      if (st.isDirectory()) {
        return c.json({ error: "is-a-directory" }, 400);
      }
      if (!st.isFile()) {
        return c.json({ error: "not-a-file" }, 400);
      }
      if (st.size > MAX_CONTENT_BYTES) {
        return c.json({
          path: resolved.realPath,
          content: "",
          truncated: true,
          size: st.size,
        });
      }
      // The checked file may be swapped before this read: never wait on a pipe
      // or device put in its place, and never follow a link put there.
      let read: DestinationRead;
      try {
        read = await readDestination(resolved.realPath, { nofollow: true });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ELOOP") {
          return c.json({ error: STATUS_ERROR[404] }, 404);
        }
        throw err;
      }
      if (read.kind === "absent") {
        return c.json({ error: STATUS_ERROR[404] }, 404);
      }
      if (read.kind === "special") {
        return c.json({ error: "not-a-file" }, 400);
      }
      const buf = read.content;
      if (buf.includes(0)) {
        return c.json({ path: resolved.realPath, content: "", binary: true });
      }
      return c.json({
        path: resolved.realPath,
        content: buf.toString("utf-8"),
      });
    }
  );

  return app;
}
