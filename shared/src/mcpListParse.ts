// SPDX-License-Identifier: AGPL-3.0-only
import { CLAUDE_AI_CONNECTOR_PREFIX } from "./mcpSet";
import {
  MCP_REDACTION_MARKER,
  mcpAddressField,
  mcpStatusWord,
  stripMcpTypeSuffix,
} from "./mcpStatusFields";
import type { McpServerStatus } from "./schemas";

/**
 * Single tolerant parser for `claude mcp list` output (hapimatic-private#2142).
 *
 * **Why this module exists.** The `claude mcp list` status line was parsed by
 * TWO hardcoded-glyph copies — `cli/src/daemon/mcpStatusPoller.ts` and
 * `server/src/utils/mcpPoller.ts` — that were already drifting (different poll
 * timeouts) and both baked the exact status glyph into the line regex
 * (`/…-\s+(check|cross|!)\s+…/`). Claude Code then changed its glyphs from the
 * LIGHT check/cross (U+2713 / U+2717) to the HEAVY variants (U+2714 / U+2718) —
 * so every connected and every failed line stopped matching and was SILENTLY
 * DROPPED, collapsing the selector to only the `!` needs-auth lines ("only 1–2
 * servers, stuck needs-auth" — the #2142 symptom).
 *
 * **The two structural fixes.**
 *  1. **Glyph-in-status-field, not glyph-in-regex.** A line is read as
 *     `name: rest`, and the status is classified from the glyph after the
 *     status separator. A future glyph change degrades a server to
 *     `status:"unknown"` (visible, unclassified) instead of dropping it, so
 *     the "one or two servers" collapse becomes structurally impossible.
 *  2. **Never-drop.** Any non-empty, non-banner `name: rest` line yields a
 *     status entry; other lines are counted (`unparsedLineCount`) so the poll
 *     can log a drift signal instead of failing invisibly.
 *
 * Both the legacy LIGHT glyphs (regression fixtures) and the current HEAVY
 * glyphs are recognized, plus `⏸` (`pending_approval`, tolerating an optional
 * U+FE0F variation selector) for project-scoped servers awaiting approval.
 *
 * **Rows are built from separate fields (#7011, Matt's M-RX1).** No text of a
 * list line is copied into a row: `url` is the scheme and host WHATWG `URL`
 * reads from the address (`mcpAddressField`), and `statusText` is a word from a
 * fixed list (`mcpStatusWord`); see `./mcpStatusFields`. A stdio command is
 * never an address, so its row shows the marker. #7011 replaced #5545's
 * redactor here.
 *
 * **The line grammar (#7011 R14, review F1).** A status separator is a ` - `
 * whose next non-space character is a known glyph, or a ` - ` followed by
 * `- Not configured`. The separator chosen is the LAST one whose left side
 * ends with a ` (TYPE)` suffix (Claude Code prints one after every http and
 * sse address), else the first; the address is the text before it. The first
 * separator is not enough: a user part can hold ` - ` and a glyph, and a cut
 * there shows part of the user part as the host, while a later cut only keeps
 * more text, of which the address field reads the scheme and host alone. `-`
 * is never a general glyph, because a stdio command such as
 * `cat --in - --token K` holds a bare ` - `. A line with no separator shows
 * the marker as its address: only a complete line is a trustworthy source of
 * a host (an LF printed inside a user part by a Claude Code build older than
 * 2.1.321 splits the line).
 *
 * **A named limit of that choice (#7011 refactor-reflection, recorded
 * unreachable).** On an address with no path, status text Claude Code prints
 * after the real glyph that holds `x@<key> (UPPER) - <glyph>` moves the chosen
 * separator into that text: the parser reads the text after the last `@` as
 * the host, and the row takes the later glyph's status (a failed row reads as
 * connected). Only Claude Code's own printed status can carry that shape; the
 * tests pin both outputs.
 */

/** ANSI CSI escape sequences (ESC `[` … letter), stripped before matching —
 *  defensive: the CLI is usually plain when piped, but a future `--color`
 *  default must not silently break the parser. The `\x1b` prefix is required so
 *  legitimate bracketed text in a name/url is never stripped. */
// eslint-disable-next-line no-control-regex
const ANSI_PATTERN = /\x1b\[[0-9;]*[A-Za-z]/g;

/** Unicode variation selector — `⏸` can arrive as `⏸` or `⏸️` (+U+FE0F). */
const VARIATION_SELECTOR = "️";

/**
 * Leading-glyph → status. Accepts BOTH light (legacy) and heavy (current)
 * check/cross variants so the parser is version-agnostic across Claude Code
 * releases. `!` = needs-auth (unchanged across versions); `⏸` = a
 * project-scoped server awaiting approval (Claude Code v2.1.154+). `⊘` (disabled
 * for the project the poll ran in) is left out on purpose (#6171): the global
 * poll runs in the daemon's cwd, so it says nothing about another project, and
 * the server stays `unknown`.
 */
const GLYPH_STATUS: Record<string, McpServerStatus["status"]> = {
  "✓": "connected", // ✓ light check (legacy)
  "✔": "connected", // ✔ heavy check (v2.1.x — current)
  "✗": "failed", // ✗ light ballot X (legacy)
  "✘": "failed", // ✘ heavy ballot X (v2.1.x — current)
  "!": "needs_auth",
  "⏸": "pending_approval", // ⏸ pause
};

/** Glyphs that end an address (#7011 R14): the status glyphs plus `⊘`, which
 *  stays `unknown` (#6171) and only selects the word "Disabled". */
const SEPARATOR_GLYPHS: Record<string, McpServerStatus["status"]> = {
  ...GLYPH_STATUS,
  "⊘": "unknown",
};
const GLYPH_WORD_HINT: Record<string, string> = { "⊘": "Disabled" };

/** Claude Code 2.1.321 prints an unconfigured server as `- Not configured`. */
const NOT_CONFIGURED = "- Not configured";

/** The status separator between an address and its status. */
const STATUS_SEPARATOR = " - ";
/** One whitespace character, as `String.prototype.trim` reads it. */
const WHITESPACE = /\s/;

/**
 * Banner / non-server lines to skip (not servers, not drift). Matched
 * case-insensitively against the trimmed line. `Checking MCP server health…`
 * is the header; `No MCP servers` is the empty-config footer.
 */
const BANNER_PATTERNS = [/^checking\b/i, /^no mcp servers\b/i];

/**
 * Claude Code 2.1.321's "MCP config diagnostics" block, printed on stdout after
 * the rows when a config has a parse error, a warning or a scope conflict
 * (#7011 R14). Its lines are counted, never rows: several hold `: `.
 */
const DIAGNOSTIC_LINE_PREFIXES = [
  "For help configuring",
  "[Error]",
  "[Warning]",
  "[Failed to parse]",
  "[Contains warnings]",
  "[Conflicting scopes]",
];
/** These two look like a server line (`Location: /x`, a server named
 *  `Server "x"`), so they count as diagnostics only after the block's header
 *  (#7011 review: a real server named `Location` keeps its row). */
const DIAGNOSTIC_BLOCK_PREFIXES = ["Location:", 'Server "'];
const DIAGNOSTIC_HEADER = "MCP config diagnostics";

/** A server line: `name: <rest>`. */
const NAME_ONLY_LINE = /^(.+?):\s+(.+)$/;

/** Result of {@link parseMcpList}: the parsed servers plus a count of the lines
 *  that did not match a server shape (for drift-count logging by the caller). */
export interface McpListParseResult {
  servers: McpServerStatus[];
  /** Non-empty, non-banner lines that made no row (no `name: rest` shape, or a
   *  diagnostics line). Their text is returned nowhere (#7011 R14). */
  unparsedLineCount: number;
}

/** One `name: rest` line read by the grammar. */
interface McpListLine {
  name: string;
  /** The text before the status separator, or the whole rest when the line
   *  has none. */
  address: string;
  hasSeparator: boolean;
  status: McpServerStatus["status"];
  /** The printed status text after the glyph, or a word hint. */
  candidate?: string;
}

function isBanner(line: string): boolean {
  return BANNER_PATTERNS.some(p => p.test(line));
}

function isDiagnosticLine(line: string, inBlock: boolean): boolean {
  return (
    line === DIAGNOSTIC_HEADER ||
    DIAGNOSTIC_LINE_PREFIXES.some(prefix => line.startsWith(prefix)) ||
    (inBlock && DIAGNOSTIC_BLOCK_PREFIXES.some(p => line.startsWith(p)))
  );
}

/**
 * Find the status separator in `rest`: of the ` - ` whose next non-space
 * character is a known glyph, or that are followed by `- Not configured`, the
 * LAST one whose left side ends with a ` (TYPE)` suffix, else the first (see
 * the line grammar in the module doc). A linear `indexOf` scan; no regex runs
 * over the whole line.
 */
function splitStatus(rest: string): {
  address: string;
  hasSeparator: boolean;
  status: McpServerStatus["status"];
  candidate?: string;
} {
  // Each candidate is read in place by index: no slice and no code point
  // array per candidate, so a line of many ` - ` stays linear (#7011 review).
  // The chosen separator is the LAST one whose left side ends with a
  // ` (TYPE)` suffix (Claude Code prints one after every http and sse
  // address), else the first: a user part can hold ` - ` and a glyph, and a
  // cut there would show part of it as the host, while a later cut only keeps
  // more text, of which the address field reads the scheme and host alone.
  let first: ReturnType<typeof readSeparator> | null = null;
  let suffixed: ReturnType<typeof readSeparator> | null = null;
  for (let from = 0; ; ) {
    const i = rest.indexOf(STATUS_SEPARATOR, from);
    if (i < 0) break;
    const separator = readSeparator(rest, i);
    if (separator) {
      first ??= separator;
      if (endsWithTypeSuffix(rest, i)) suffixed = separator;
    }
    from = i + 1;
  }
  const chosen = suffixed ?? first;
  if (!chosen) return { address: rest, hasSeparator: false, status: "unknown" };
  return { ...chosen, hasSeparator: true };
}

/** The separator at `i` (a ` - ` whose next non-space character is a known
 *  glyph, or `- Not configured`), or `null`. Reads in place, no slice. */
function readSeparator(
  rest: string,
  i: number
): {
  address: string;
  status: McpServerStatus["status"];
  candidate: string;
} | null {
  let j = i + STATUS_SEPARATOR.length;
  while (j < rest.length && WHITESPACE.test(rest[j] ?? "")) j++;
  if (
    rest.startsWith(NOT_CONFIGURED, j) &&
    (j + NOT_CONFIGURED.length === rest.length ||
      rest[j + NOT_CONFIGURED.length] === " ")
  ) {
    return {
      address: rest.slice(0, i),
      status: "unknown",
      candidate: "Not configured",
    };
  }
  const codePoint = rest.codePointAt(j);
  const glyph = codePoint === undefined ? "" : String.fromCodePoint(codePoint);
  const status = SEPARATOR_GLYPHS[glyph];
  if (!status) return null;
  const hint = GLYPH_WORD_HINT[glyph];
  if (hint !== undefined) {
    return { address: rest.slice(0, i), status, candidate: hint };
  }
  let after = j + glyph.length;
  if (rest.startsWith(VARIATION_SELECTOR, after)) after += 1;
  // The status text runs to the next ` - ` at most: a word is chosen by
  // equality, so a longer text never selects one anyway. Bounded, so the
  // scan stays linear.
  const next = rest.indexOf(STATUS_SEPARATOR, after);
  const candidate = rest.slice(after, next < 0 ? rest.length : next).trim();
  return { address: rest.slice(0, i), status, candidate };
}

/** Longest type word Claude Code prints after an address, with room to spare. */
const TYPE_SUFFIX_MAX = 32;

/** Whether `rest` holds ` (TYPE)` right before index `i`: an upper-case word
 *  of at most {@link TYPE_SUFFIX_MAX} characters. A bounded backward read. */
function endsWithTypeSuffix(rest: string, i: number): boolean {
  if (rest[i - 1] !== ")") return false;
  let k = i - 2;
  while (k >= 0 && i - 2 - k < TYPE_SUFFIX_MAX && /[A-Z-]/.test(rest[k] ?? ""))
    k--;
  const word = rest.slice(k + 1, i - 1);
  return rest[k] === "(" && rest[k - 1] === " " && /^[A-Z][A-Z-]*$/.test(word);
}

/**
 * Read every line of `claude mcp list` stdout. Banners are skipped; a
 * `name: rest` line is returned for each server line; every other non-empty
 * line (diagnostics included) is only counted.
 */
function readMcpListLines(stdout: string): {
  lines: McpListLine[];
  unparsedLineCount: number;
} {
  const lines: McpListLine[] = [];
  let unparsedLineCount = 0;
  let inDiagnosticBlock = false;
  for (const rawLine of stdout.split("\n")) {
    // A CR, or a Unicode line or paragraph separator, becomes a space, so a
    // line holding one stays a row (#7011 R14, review).
    const line = rawLine
      .replace(ANSI_PATTERN, "")
      .replaceAll("\r", " ")
      .replaceAll("\u2028", " ")
      .replaceAll("\u2029", " ")
      .trim();
    if (!line || isBanner(line)) continue;
    if (line === DIAGNOSTIC_HEADER) inDiagnosticBlock = true;
    if (isDiagnosticLine(line, inDiagnosticBlock)) {
      unparsedLineCount++;
      continue;
    }
    const m = line.match(NAME_ONLY_LINE);
    if (!m) {
      unparsedLineCount++;
      continue;
    }
    const [, name, rest] = m;
    lines.push({ name: name.trim(), ...splitStatus(rest) });
  }
  return { lines, unparsedLineCount };
}

/**
 * Parse `claude mcp list` stdout into servers, never dropping a server line.
 *
 * - Empty and banner lines are skipped.
 * - `name: <address> - <glyph> <status>` → classified by the glyph; `url` is
 *   the address field and `statusText` a fixed word (#7011).
 * - `name: <rest>` with no status separator → a `status:"unknown"` server
 *   with `url` the marker, so it is still visible.
 * - Anything else non-empty/non-banner (the diagnostics block included) →
 *   counted in `unparsedLineCount` for the caller to log, not discarded
 *   silently and never returned as text.
 */
export function parseMcpList(stdout: string): McpListParseResult {
  const { lines, unparsedLineCount } = readMcpListLines(stdout);
  const servers: McpServerStatus[] = lines.map(line => ({
    name: line.name,
    url: line.hasSeparator
      ? mcpAddressField(line.address)
      : MCP_REDACTION_MARKER,
    status: line.status,
    statusText: mcpStatusWord(line.status, line.candidate),
  }));
  return { servers, unparsedLineCount };
}

/**
 * The raw stdio commands in `claude mcp list` stdout, for the daemon's RAM
 * sampler ONLY (#7011 R17, decision DW-1): it ties each stdio server to its
 * processes by the command line, which a status row no longer carries.
 *
 * These are RAW command lines and can hold a key passed as an argument. They
 * must never be put in a status row, a reply, a request, a store or a log
 * line, and never leave the daemon process.
 *
 * A server line counts as a stdio command only when its address has no
 * trailing ` (TYPE)` suffix (Claude Code prints one after every http and sse
 * address), its address field is the marker, and its first token holds no
 * `://` and does not start with `${`. A drifted line with no status separator
 * is read whole.
 */
export function parseMcpListCommands(
  stdout: string
): Array<{ name: string; command: string }> {
  const commands: Array<{ name: string; command: string }> = [];
  for (const line of readMcpListLines(stdout).lines) {
    const command = line.address.trim();
    if (!command || stripMcpTypeSuffix(command) !== command) continue;
    if (mcpAddressField(command) !== MCP_REDACTION_MARKER) continue;
    const firstToken = command.split(" ")[0] ?? "";
    if (firstToken.includes("://") || firstToken.startsWith("${")) continue;
    commands.push({ name: line.name, command });
  }
  return commands;
}

/**
 * Reclassify Anthropic-hosted connectors (the `claude.ai ` display-name prefix)
 * from `connected` to `hosted`. Pure; shared by both pollers (was duplicated).
 */
export function classifyHostedServers(
  servers: McpServerStatus[]
): McpServerStatus[] {
  return servers.map(s =>
    s.name.startsWith(CLAUDE_AI_CONNECTOR_PREFIX) && s.status === "connected"
      ? { ...s, status: "hosted" as const }
      : s
  );
}
