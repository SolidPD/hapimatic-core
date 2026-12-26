// SPDX-License-Identifier: AGPL-3.0-only
import { Hono } from "hono";
import { lstat, readdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { WebAppEnv } from "../middleware/auth";
import {
  HOOK_SCRIPT_EXTENSIONS,
  resolveClaudeConfigDir,
  validateHookRegistration,
  listSettingsHookRegistrations,
  collectHookFiles,
  referencedPaths,
  type RegisteredHook,
} from "../../porter/hookRegistrationValidator";
import {
  assertContained,
  PathEscapeError,
} from "../../porter/archiveContainment";
import {
  isNothingThere,
  isRefusedAgentName,
  listAgentFiles,
  MARKDOWN_EXTENSIONS,
} from "../../porter/agentFiles";
import {
  resolveHostConfigPath,
  type ImportResult,
} from "../../porter/importArchive";
import {
  readDestination,
  type DestinationRead,
} from "../../porter/regularFile";
import {
  isTestCopy,
  type InstanceSeams,
} from "../../porter/testInstanceDestination";
import type { PorterLastImportBox } from "./porterImport";
import { isOwnerNamespace } from "./guards";
import {
  isSafeMachinePath,
  machinePathPrefixDenial,
} from "../../utils/pathSecurity";
import { defineCapability } from "@hapi/protocol";
import { credentialPathPart } from "@hapi/protocol/porter";
import { testInstanceFolder } from "@hapi/protocol/testInstanceFolder";
import { cataloged } from "../../capabilities/cataloged";

/**
 * Configuration Porter installed-state read surface (issue #2343, epic #2339
 * Sub D, Task 11). Consumer: #2344 R1's four tabs.
 *
 * `GET /porter/installed` — returns the currently-installed skills, agents, and
 * hooks read from `CLAUDE_CONFIG_DIR || ~/.claude` (resolution per Task 5), or, on a
 * test instance, from its own config folder (#7502). For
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
 * namespace is always the default one (`isOwnerNamespace`). This view shows the files of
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

/**
 * The text of a config file, null when it is absent, or why it is refused.
 * Never waits (#5759): a pipe, socket or device is not opened, and a folder
 * fails at once. Any other error is thrown.
 */
async function readConfigFile(
  path: string
): Promise<{ text: string } | { refused: string } | null> {
  let read: DestinationRead;
  try {
    read = await readDestination(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EISDIR") {
      return { refused: "is-a-directory" };
    }
    throw err;
  }
  if (read.kind === "absent") return null;
  if (read.kind === "special") return { refused: "not-a-file" };
  return { text: read.content.toString("utf-8") };
}

/** What stands in place of an address that is not plain. */
const ADDRESS_NOT_SHOWN = "address not shown";

/**
 * Where a marketplace comes from, shown only when all of it is plain: a local
 * path, `owner/repo`, or a scheme, a server and a path of letters, digits and
 * `. _ ~ -`. Anything else is not shown at all, never in part: a sign-in can stand
 * in an address in more spellings than a rule that cuts it out can know. The path
 * of an address is shown only for a git repository, because the path of a direct
 * link can be the key. The rest of a record can hold request headers.
 */
function marketplaceAddress(source: unknown): string {
  const isText = typeof source === "string";
  const s = (isText ? { url: source } : source) as {
    source?: unknown;
    repo?: unknown;
    url?: unknown;
    path?: unknown;
  } | null;
  const address = [s?.repo, s?.url].find(v => typeof v === "string") as
    | string
    | undefined;
  if (address === undefined) {
    if (typeof s?.path !== "string") return "";
    const isPlain =
      /^(?:~|\.\.?)?\/(?!\/)/.test(s.path) && !/@|:\//.test(s.path);
    return isPlain ? s.path : ADDRESS_NOT_SHOWN;
  }
  const isGit = s?.source === "git" || s?.source === "github";
  // An owner has no dot, so a direct link without its scheme is none.
  if ((isGit || isText) && /^[\w-]+\/[\w.-]+$/.test(address)) return address;
  const server =
    /^((?:https?|ssh|git):\/\/[A-Za-z\d.-]+(?::\d+)?)(?:\/[\w.~/-]*)?$/.exec(
      address
    )?.[1];
  if (server === undefined) return ADDRESS_NOT_SHOWN;
  return isGit ? address : server;
}

interface InstalledPlugins {
  marketplaces: { name: string; source: string }[];
  plugins: { name: string; marketplace?: string; version?: string }[];
  /** The plugin files that are there but are no regular file: not read. */
  notRead?: string[];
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
  const readJson = async (name: string) => {
    const read = await readConfigFile(join(pluginsDir, name));
    if (read !== null && "refused" in read) (out.notRead ??= []).push(name);
    return read !== null && "text" in read ? JSON.parse(read.text) : null;
  };

  try {
    const raw = await readJson("known_marketplaces.json");
    const source = Array.isArray(raw) ? raw : (raw?.marketplaces ?? raw);
    if (source && typeof source === "object") {
      for (const [key, value] of Object.entries(source)) {
        const name =
          typeof (value as { name?: unknown })?.name === "string"
            ? (value as { name: string }).name
            : key;
        out.marketplaces.push({
          name,
          source: marketplaceAddress((value as { source?: unknown })?.source),
        });
      }
    }
  } catch {
    // broken text, or a file that may not be read: leave empty
  }

  try {
    const raw = await readJson("installed_plugins.json");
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
        // The usual shape: `name@marketplace` → one record per install.
        const record = (Array.isArray(value) ? value[0] : value) as {
          marketplace?: unknown;
          version?: unknown;
        } | null;
        const at = key.lastIndexOf("@");
        out.plugins.push({
          name: key,
          marketplace:
            typeof record?.marketplace === "string"
              ? record.marketplace
              : at > 0
                ? key.slice(at + 1)
                : undefined,
          version:
            typeof record?.version === "string" ? record.version : undefined,
        });
      }
    }
  } catch {
    // broken text, or a file that may not be read: leave empty
  }

  return out;
}

export interface InstalledConfigResponse {
  claudeDir: string;
  skills: string[];
  /**
   * #7597: paths below `agents/`, such as `review/deep.md`, and nothing else about
   * them. A folder link out of the home folder is not read and stands here as its own
   * path. Where a link leads is never said.
   */
  agents: string[];
  /** #7597: the agents list ended early or left out a folder: some may be missing. */
  agentsCut?: true;
  /**
   * #7515: `command` of a registration, and each of `orphanRegistrations`, is the
   * label of {@link shownRegistrations}, never the command itself.
   */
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
   *
   * #7515: shown through {@link shownLastImport}: labels stand in place of hook
   * commands, and the hashes over MCP entries are masked. A field added to the
   * result that can carry a command or a setting's value needs the same there.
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
 *      shows: a hook name that does not end like a hook script, an agent name with
 *      a leading dot in any part, or one below a folder that is not `.md` or lies
 *      too deep ({@link isRefusedAgentName}). Before the disk, so the answer is the
 *      same whether the file exists or not.
 *      (1b) Then an agent's folders (#7597): a linked one is refused before anything
 *      behind it is asked for. The agents list names hidden files, and those behind
 *      a linked folder, all the same, because Claude Code loads them; only their
 *      preview is refused.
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
 * `secrets.md` or a `settings.py` in a linked project. If `agents` itself is a link
 * to a wrong place, that holds for each `.md` file up to 8 folders below it too
 * (#7597). An optional `followableRoots` allowlist is the recorded future hardening.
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

/** Is there a link at `path`, whatever it leads to? Nothing there is no link. */
async function isLink(path: string): Promise<boolean> {
  try {
    return (await lstat(path)).isSymbolicLink();
  } catch (err) {
    if (isNothingThere(err)) return false;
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
  /** #7502: on a test instance no link leads out of the config folder. */
  onlyInside: boolean;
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
  if (dimension === "agents" && isRefusedAgentName(asked)) return forbidden;
  if (
    dimension === "hooks" &&
    asked !== "" &&
    !SHOWN_EXTENSIONS.hooks.has(extname(asked).toLowerCase())
  ) {
    return forbidden;
  }

  const realConfigDir = await realpathOrNull(claudeDir);
  const realRoot = await realpathOrNull(root);
  // Step 1b: no linked folder on the way to an agent. From the top and without
  // following a link, so the answer does not tell what lies behind one.
  if (dimension === "agents" && asked.includes(sep) && realRoot !== null) {
    if (opts.onlyInside && !realRoot.startsWith(realConfigDir + sep)) {
      return forbidden;
    }
    let folder = realRoot;
    for (const part of asked.split(sep).slice(0, -1)) {
      folder = join(folder, part);
      if (await isLink(folder)) return forbidden;
    }
  }
  const realPath = await realpathOrNull(lexical);
  if (realConfigDir === null || realRoot === null || realPath === null) {
    return { ok: false, status: 404 };
  }
  // The tab folder itself (e.g. name="./") is a directory read: malformed.
  if (realPath === realRoot) return { ok: false, status: 400 };

  if (opts.onlyInside && !realPath.startsWith(realConfigDir + sep)) {
    return forbidden;
  }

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
      // Agents are plain files, by their path below `agents/` (`review/deep.md`).
      return { root: join(claudeDir, "agents"), relativeName: name };
  }
}

/** #3546 read-back redaction placeholder — a fixed marker, never a real value. */
const REDACTED_VALUE = "••••••••";

/**
 * What the view shows for a hook's command (#7515): the files of the config
 * folder it names, as {@link referencedPaths} reads them. Nothing else of the
 * command is shown, because any other word of it can be a secret; a name with any
 * character but letters, digits and `_ . / -` is left out too, because a value can
 * hang on it (`x.sh?sig=...`).
 */
function hookCommandLabel(command: string, claudeDir: string): string {
  // Without a slash at its end: `referencedPaths` puts the folder's text in front
  // of what follows `.claude`, so `.claude-x/` beside it would read as inside.
  const root = resolve(claudeDir);
  const names = referencedPaths(command, root)
    .filter(path => isAbsolute(path))
    .map(path => relative(root, path))
    .filter(name => /^[\w./-]+$/.test(name) && !name.startsWith(".."));
  return names.length > 0
    ? [...new Set(names)].join(", ")
    : "command not shown";
}

/**
 * The registrations as the view shows them (#7515). The place (`Stop 2 of 5`)
 * makes every label unique: the page finds a dead hook's row, and keys its rows,
 * by this text. Fields are copied by name, so one added to
 * {@link RegisteredHook} later is not shown by accident.
 */
function shownRegistrations(
  hooks: readonly RegisteredHook[],
  orphanCommands: readonly string[],
  claudeDir: string
): { registrations: RegisteredHook[]; orphanRegistrations: string[] } {
  const orphans = new Set(orphanCommands);
  const totals = new Map<string, number>();
  for (const { event } of hooks)
    totals.set(event, (totals.get(event) ?? 0) + 1);
  const seen = new Map<string, number>();
  const registrations: RegisteredHook[] = [];
  const orphanRegistrations: string[] = [];
  for (const { event, command, matcher } of hooks) {
    const place = (seen.get(event) ?? 0) + 1;
    seen.set(event, place);
    const label = `${hookCommandLabel(command, claudeDir)} (${event} ${place} of ${totals.get(event)})`;
    registrations.push({
      event,
      command: label,
      ...(matcher === undefined ? {} : { matcher }),
    });
    if (orphans.has(command)) orphanRegistrations.push(label);
  }
  return { registrations, orphanRegistrations };
}

/**
 * A copy of the last import's result for the view (#7515): labels in place of
 * hook commands, and no hash made over an MCP entry (a short value could be
 * found from it). The labels name files of the folder that import wrote to, which
 * an isolated import has of its own. The kept result itself is not changed.
 */
function shownLastImport(
  result: ImportResult | null | undefined
): ImportResult | null {
  if (!result) return null;
  const label = (command: string): string =>
    hookCommandLabel(command, result.claudeDir);
  const withoutHashes = (
    file: ImportResult["mcp"]["host"]
  ): ImportResult["mcp"]["host"] => ({
    ...file,
    skipped: file.skipped.map(conflict => ({
      ...conflict,
      incomingHash: REDACTED_VALUE,
      existingHash: REDACTED_VALUE,
    })),
  });
  return {
    ...result,
    hookValidation: {
      ...result.hookValidation,
      orphanRegistrations: result.hookValidation.orphanRegistrations.map(label),
    },
    // One row can hold several commands, joined with "; " by the settings merge:
    // the space keeps a file name that ends its command a word of its own.
    mergedHookRegistrations: result.mergedHookRegistrations.map(merged => ({
      ...merged,
      command: label(merged.command.replaceAll("; ", " ; ")),
    })),
    mcp: {
      ...result.mcp,
      host: withoutHashes(result.mcp.host),
      perAccount: result.mcp.perAccount.map(withoutHashes),
    },
  };
}

/**
 * The settings of an MCP server that are masked (#3546, #7515); a `__url__`-slot
 * credential lives in `url`.
 */
const MASKED_MCP_FIELDS: ReadonlySet<string> = new Set([
  "env",
  "headers",
  "url",
  "headersHelper",
  "oauth",
]);

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/** An object keeps its key names; any other value is masked whole. */
function maskValue(value: unknown): unknown {
  if (value === null || value === undefined) return value;
  if (!isPlainObject(value)) return REDACTED_VALUE;
  return Object.fromEntries(
    Object.keys(value).map(key => [key, REDACTED_VALUE])
  );
}

/** Masks {@link MASKED_MCP_FIELDS} at every depth; the rest stays as it is. */
function maskMcpFields(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(maskMcpFields);
  if (!isPlainObject(value)) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, inner]) => [
      key,
      MASKED_MCP_FIELDS.has(key) ? maskValue(inner) : maskMcpFields(inner),
    ])
  );
}

/**
 * #3546 (R9 / ADR-0006 §Security), #7515: redact credential-bearing VALUES from
 * an MCP stanza before it is read back over `GET /porter/content?dimension=mcp`.
 * Keeps every KEY NAME and the non-secret structure (command/args/type, the
 * review value) but replaces the values of {@link MASKED_MCP_FIELDS} with a fixed
 * placeholder, whatever their shape and however deep they stand (a hand-written
 * entry need not have the documented shape). An entry that is no object holds no
 * key name to keep and is masked whole. Positional `args` secrets cannot be
 * pinpointed without the export-time manifest (this route reads the live
 * `~/.claude.json`, which carries no slot metadata) and are the documented
 * residual accepted under #2600 for this operator-only, JWT-gated surface.
 */
function redactMcpStanza(server: unknown): unknown {
  return isPlainObject(server) ? maskMcpFields(server) : REDACTED_VALUE;
}

export function createPorterInstalledRoutes(
  opts?: InstanceSeams & {
    /** Override the config root (for tests). Defaults to `CLAUDE_CONFIG_DIR || ~/.claude`. */
    claudeDir?: string;
    /** #7502: the instance's data dir; a test instance's config root is in it. */
    dataDir?: string;
    /**
     * Override the host `.claude.json` path for the MCP dimension (for tests).
     * Resolved via `resolveHostConfigPath` (#2620/#1551 precedence) otherwise.
     */
    hostConfigPath?: string;
    /** #3590 (K6/D7): shared last-import box; exposes `lastImport` on the response. */
    lastImport?: PorterLastImportBox;
  }
): Hono<WebAppEnv> {
  const app = new Hono<WebAppEnv>();

  /**
   * The config folder this view shows (#7502): on a test instance its own, the one its
   * sessions run on and its imports go to.
   */
  const place = (): {
    claudeDir: string;
    hostConfigPath: string;
    onlyInside: boolean;
  } => {
    const own =
      opts?.claudeDir === undefined &&
      opts?.dataDir !== undefined &&
      isTestCopy(opts)
        ? testInstanceFolder(opts.dataDir)
        : undefined;
    return {
      claudeDir: opts?.claudeDir ?? own ?? resolveClaudeConfigDir(),
      hostConfigPath: resolveHostConfigPath(
        opts?.hostConfigPath,
        opts?.claudeDir ?? own
      ),
      onlyInside: own !== undefined,
    };
  };

  /** Login and settings files, never shown under any name (step 4). */
  const heldBackFiles = (at: ReturnType<typeof place>): string[] => [
    at.hostConfigPath,
    join(homedir(), ".claude.json"),
    // The default folder too: another one than `claudeDir` on a server with
    // CLAUDE_CONFIG_DIR set.
    ...[at.claudeDir, join(homedir(), ".claude")].flatMap(dir => [
      join(dir, ".credentials.json"),
      join(dir, "settings.json"),
      join(dir, "settings.local.json"),
    ]),
  ];

  app.get(
    "/porter/installed",
    cataloged(
      defineCapability({
        id: "porter.list-installed",
        domain: "porter",
        surface: "rest",
        description:
          "List the installed Claude config: skills, agents, plugins, hook files, and hook registrations with the config files each command names (never its text), plus the last import's result.",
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
      if (!isOwnerNamespace(c.get("namespace"))) {
        return c.json({ error: STATUS_ERROR[403] }, 403);
      }
      const at = place();
      const { claudeDir } = at;

      const [skills, agents, hookFiles, registrations, validation, plugins] =
        await Promise.all([
          listDimensionEntries(join(claudeDir, "skills")),
          // On a test instance no folder link out of its own folder is read (#7502).
          listAgentFiles(
            join(claudeDir, "agents"),
            at.onlyInside ? claudeDir : homedir()
          ),
          collectHookFiles(join(claudeDir, "hooks")),
          listSettingsHookRegistrations(claudeDir),
          validateHookRegistration(claudeDir),
          readInstalledPlugins(claudeDir),
        ]);

      // A hook file that is a link is listed only when its preview is served.
      const heldBack = heldBackFiles(at);
      const served = await Promise.all(
        hookFiles.map(
          ({ path, isLink }) =>
            !isLink ||
            resolveServedConfigFile({
              claudeDir,
              dimension: "hooks",
              name: relative(join(claudeDir, "hooks"), path),
              heldBackFiles: heldBack,
              onlyInside: at.onlyInside,
            }).then(
              r => r.ok,
              () => false
            )
        )
      );
      const files = hookFiles.filter((_, i) => served[i]).map(f => f.path);
      const listed = new Set(files);

      const response: InstalledConfigResponse = {
        claudeDir,
        skills,
        agents: agents.names,
        ...(agents.cut ? { agentsCut: true as const } : {}),
        hooks: {
          files,
          orphanFiles: validation.orphanFiles.filter(f => listed.has(f)),
          ...shownRegistrations(
            registrations,
            validation.orphanRegistrations,
            claudeDir
          ),
        },
        plugins,
        lastImport: shownLastImport(opts?.lastImport?.current),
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
          "Return one installed item: the text of a skill, agent or hook, or one MCP server's entry (command and args as written; env, headers, url and sign-in values masked). Never the whole ~/.claude.json.",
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
      if (!isOwnerNamespace(c.get("namespace"))) {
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

      const at = place();
      const { claudeDir } = at;

      // MCP dimension (#3116 Task 3): extract ONLY the requested server's stanza
      // from `~/.claude.json` — NEVER the whole file (it holds OAuth tokens).
      if (dimension === "mcp") {
        const { hostConfigPath } = at;
        if (at.onlyInside) {
          const real = await realpathOrNull(hostConfigPath);
          const realDir = await realpathOrNull(claudeDir);
          if (real !== null && !real.startsWith(`${realDir}${sep}`)) {
            return c.json({ error: STATUS_ERROR[403] }, 403);
          }
        }
        let read: Awaited<ReturnType<typeof readConfigFile>>;
        try {
          read = await readConfigFile(hostConfigPath);
        } catch {
          return c.json({ error: "read-failed" }, 500);
        }
        if (read === null) {
          return c.json({ error: STATUS_ERROR[404] }, 404); // host file absent
        }
        if ("refused" in read) return c.json({ error: read.refused }, 400);
        let config: Record<string, unknown> | null;
        try {
          config = JSON.parse(read.text) as Record<string, unknown> | null;
        } catch {
          return c.json({ error: "invalid-config" }, 500);
        }
        const servers = (config?.mcpServers ?? {}) as Record<string, unknown>;
        // Own-property lookup ONLY — a bare `servers[name]` with name="__proto__"
        // / "constructor" would return inherited junk, never an own stanza.
        if (!Object.hasOwn(servers, name)) {
          return c.json({ error: STATUS_ERROR[404] }, 404);
        }
        // #3546 (R9 / ADR-0006), #7515: redact the values of MASKED_MCP_FIELDS
        // before read-back and keep the key names + structure for review. `command`
        // and `args` stay as written.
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
        heldBackFiles: heldBackFiles(at),
        onlyInside: at.onlyInside,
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
