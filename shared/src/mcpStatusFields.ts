// SPDX-License-Identifier: AGPL-3.0-only
import type { McpServerStatus } from "./schemas";

/**
 * MCP status rows built from separate fields only (hapimatic-private#7011).
 *
 * **Why.** Matt's ruling M-RX1 (2026-11-30) for the whole class #5545 kept
 * finding: "One ruling for the class: merge it as a strict improvement, and
 * widen the method", with the option "the status output is built from separate
 * fields only (the server's name, the scheme and host read by the product's own
 * parser, and a status word from a fixed list), never from the raw text line."
 * #5545's redactor matched patterns in raw text, so each review found a new
 * shape it missed. Building a row from fields removes the class: no part of a
 * query, fragment, path, user part, command or printed status reaches a row.
 *
 * **The four fields.** Every row this module returns has exactly these keys:
 *  - `name`: the server's name, as the source gave it (a non-string becomes
 *    the marker);
 *  - `url`: the address field, {@link mcpAddressField};
 *  - `status`: one value of `McpServerStatusSchema`'s enum (anything else
 *    becomes `unknown`);
 *  - `statusText`: a word from {@link MCP_STATUS_WORDS}, {@link mcpStatusWord}.
 *
 * **The parser is WHATWG `URL`.** It is the parser the product uses on tool and
 * node addresses (`cli/src/extensions/agent-codex/codex/happyMcpStdioBridge.ts`,
 * `normalizeNodeWebUrl` in `./federation`) and the one Claude Code 2.1.321
 * builds its http and sse transports with (`new URL(x.url)`), so the host shown
 * is the host the product connects to. One exception: on the `claude mcp list`
 * fallback path an address written with `${VAR}` is printed in its authored
 * form, so `https://${MCP_HOST}/mcp` shows `https://${mcp_host}`.
 *
 * **What it does not cover** (each pinned by a test as a named limit):
 *  - the name, which is one of the four fields (F-W2);
 *  - the host and port as the parser reads them: when a user part is cut by
 *    `/`, `?`, `#` or `\` before its `@`, the parser reads the text before the
 *    cut as the host (F-W1, R2-RES's class); the product connects to that text,
 *    so such a config cannot work with its key;
 *  - a key that is itself the host or a host label (L-HOST): that config works,
 *    and the host is one of the four fields.
 *
 * **Idempotent.** Every function maps its own output to itself, so a row that
 * already passed one choke point passes the next unchanged.
 *
 * **Never in the porter.** MCP config export and import must round-trip real
 * configs; porter code never calls this module (#5545 R9, #7011 R20).
 *
 * #7011 replaced #5545's redactor with this module at every place #5545 put it.
 */

/** What a removed address (or a non-string name) shows. The same literal
 *  #5545's rows carried, so rows from either build read alike. */
export const MCP_REDACTION_MARKER = "<redacted>";

/**
 * The fixed status words, by status. The first entry is each status's default.
 * The other entries are Claude Code 2.1.321's printed status strings (read from
 * its binary text, never executed) that a candidate may select by exact,
 * case-insensitive equality.
 */
export const MCP_STATUS_WORDS = {
  connected: ["Connected"],
  hosted: ["Connected"],
  failed: ["Failed to connect", "Connection error"],
  needs_auth: ["Needs authentication"],
  pending_approval: ["Pending approval"],
  unknown: ["Unknown", "Pending", "Disabled", "Not configured"],
} as const satisfies Record<
  McpServerStatus["status"],
  readonly [string, ...string[]]
>;

/** The `mcp-status` capability's fixed refusal. It is byte-equal to the CLI
 *  handler's only refusal (`cli/src/claude/services/capabilityHandlers.ts`),
 *  so a current session's refusal passes the server unchanged. */
const MCP_STATUS_REFUSAL_CODE = "mcp_status_unavailable";
const MCP_STATUS_REFUSAL_ERROR =
  "MCP status could not be read for this session.";

/** The schemes an address may show; anything else shows the marker. */
const ADDRESS_SCHEMES: ReadonlySet<string> = new Set([
  "http:",
  "https:",
  "ws:",
  "wss:",
]);

/** A type suffix Claude Code prints after an http or sse address: `(HTTP)`. */
const TYPE_SUFFIX = /^[A-Z][A-Z-]*$/;

type McpStatusValue = McpServerStatus["status"];

function isMcpStatusValue(value: unknown): value is McpStatusValue {
  return typeof value === "string" && Object.hasOwn(MCP_STATUS_WORDS, value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Remove a trailing ` (TYPE)` (Claude Code prints `${url} (HTTP)` for an http
 * or sse server) without a regex over the whole address (the regexp lint rules
 * are errors for `shared/**`). Returns `text` unchanged when it has none.
 */
export function stripMcpTypeSuffix(text: string): string {
  if (!text.endsWith(")")) return text;
  const open = text.lastIndexOf(" (");
  if (open < 0) return text;
  return TYPE_SUFFIX.test(text.slice(open + 2, -1))
    ? text.slice(0, open)
    : text;
}

/**
 * The address field (R12): `scheme://host` of the address as WHATWG `URL`
 * reads it, or {@link MCP_REDACTION_MARKER} when the text is not a string, the
 * parser refuses it, the scheme is not http, https, ws or wss, or the host is
 * empty. `host` keeps a non-default port and drops a default one, as the
 * parser does. No other part of the parsed address is ever read.
 *
 * A stdio command is never an address: callers pass the marker for one (the
 * live path) or rely on the parser refusing a command line (the fallback path).
 */
export function mcpAddressField(text: unknown): string {
  if (typeof text !== "string") return MCP_REDACTION_MARKER;
  let parsed: URL;
  try {
    parsed = new URL(stripMcpTypeSuffix(text.trim()));
  } catch {
    return MCP_REDACTION_MARKER;
  }
  if (!ADDRESS_SCHEMES.has(parsed.protocol) || parsed.hostname === "") {
    return MCP_REDACTION_MARKER;
  }
  return `${parsed.protocol}//${parsed.host}`;
}

/**
 * The status word (R13): an entry of {@link MCP_STATUS_WORDS} for `status`.
 * A string `candidate` selects an entry only when it equals one exactly,
 * ignoring case and surrounding space; otherwise the status's first entry is
 * returned. The candidate's text is never returned as given.
 */
export function mcpStatusWord(
  status: McpStatusValue,
  candidate?: unknown
): string {
  const words: readonly string[] = isMcpStatusValue(status)
    ? MCP_STATUS_WORDS[status]
    : MCP_STATUS_WORDS.unknown;
  if (typeof candidate === "string") {
    const wanted = candidate.trim().toLowerCase();
    const hit = words.find(word => word.toLowerCase() === wanted);
    if (hit !== undefined) return hit;
  }
  return words[0] ?? MCP_STATUS_WORDS.unknown[0];
}

/**
 * Rebuild one row from its fields (R11). Any input is accepted: a non-object
 * gives a row of markers with status `unknown`; every key other than the four
 * is dropped; an older build's raw `url` or `statusText` is never copied.
 */
export function fieldMcpServerStatus(row: unknown): McpServerStatus {
  const fields = isRecord(row) ? row : {};
  const status: McpStatusValue = isMcpStatusValue(fields.status)
    ? fields.status
    : "unknown";
  return {
    name: typeof fields.name === "string" ? fields.name : MCP_REDACTION_MARKER,
    url: mcpAddressField(fields.url),
    status,
    statusText: mcpStatusWord(status, fields.statusText),
  };
}

/** Rebuild every row; a value that is not an array gives no rows. */
export function fieldMcpServerStatuses(rows: unknown): McpServerStatus[] {
  return Array.isArray(rows) ? rows.map(fieldMcpServerStatus) : [];
}

/** A status update rebuilt from its fields, as {@link fieldMcpStatusUpdate}
 *  returns it. */
export interface FieldedMcpStatusUpdate {
  servers: McpServerStatus[];
  checkedAt: string;
  projectDir?: string;
  machineId?: string;
  disabledServers?: string[];
}

/**
 * Rebuild an `McpStatusUpdate`-shaped value (R16, R22): fielded rows, the
 * string `checkedAt`, and each optional key only when it has its schema type
 * (`McpStatusUpdateSchema`). Every other key is dropped. Returns `null` when
 * the value is not an object with a `servers` array and a string `checkedAt`
 * (every build sends `checkedAt`, since the schema requires it).
 */
export function fieldMcpStatusUpdate(
  value: unknown
): FieldedMcpStatusUpdate | null {
  if (!isRecord(value) || !Array.isArray(value.servers)) return null;
  if (typeof value.checkedAt !== "string") return null;
  const out: FieldedMcpStatusUpdate = {
    servers: fieldMcpServerStatuses(value.servers),
    checkedAt: value.checkedAt,
  };
  if (typeof value.projectDir === "string") out.projectDir = value.projectDir;
  if (typeof value.machineId === "string") out.machineId = value.machineId;
  const disabled = value.disabledServers;
  if (
    Array.isArray(disabled) &&
    disabled.every(entry => typeof entry === "string")
  ) {
    out.disabledServers = [...(disabled as string[])];
  }
  return out;
}

/** A fresh copy of the `mcp-status` capability's fixed refusal. */
export function mcpStatusRefusal(): {
  ok: false;
  code: string;
  error: string;
} {
  return {
    ok: false,
    code: MCP_STATUS_REFUSAL_CODE,
    error: MCP_STATUS_REFUSAL_ERROR,
  };
}

/**
 * Rebuild an `mcp-status` capability reply (R16) as
 * `{ ok: true, status: <fieldMcpStatusUpdate> }`. Anything else becomes the
 * fixed refusal: a reply that is not `ok: true`, a status that
 * {@link fieldMcpStatusUpdate} cannot read, an `ok: false` refusal of any
 * text, the RPC error envelope `{ type: "error", errorMessage }`, a string or
 * `null`. A refusal's own `code` is not kept, because a code string can hold
 * key-shaped text.
 */
export function fieldMcpStatusResponse(data: unknown): unknown {
  if (!isRecord(data) || data.ok !== true) return mcpStatusRefusal();
  const status = fieldMcpStatusUpdate(data.status);
  if (status === null) return mcpStatusRefusal();
  return { ok: true, status };
}
