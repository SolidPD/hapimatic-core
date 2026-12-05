// SPDX-License-Identifier: AGPL-3.0-only
import {
  MCP_REDACTION_MARKER,
  classifyHostedServers,
  mcpAddressField,
  mcpStatusWord,
  type McpServerStatus,
} from "@hapi/protocol";

/**
 * Issue #6171: the `mcp_status` control reply, as the status rows the UI shows.
 *
 * Measured on Claude Code 2.1.312: `response.mcpServers[]` carries each server
 * this process loaded, as `{ name, status, config: { type, url? | command? },
 * tools }`. A server denied by the session's `deniedMcpServers` is not in it, so
 * unlike `claude mcp list` this is the session's own truth. Statuses seen:
 * `connected`, `failed`, `needs-auth`, `pending`, `disabled`. A status this code
 * does not know maps to `unknown`, the way `parseMcpList` treats an unknown
 * glyph; its `statusText` is a fixed word (#7011).
 *
 * Issue #5545: a row's `config` is `{ type, url, headers, oauth }` for an
 * http/sse server and `{ type: "stdio", command, args }` for a stdio one, and
 * Claude Code pre-redacts only a `managed`-scope URL, so a user-scope URL
 * (Tavily's, with its key in the query string) arrives raw (#5545 research, a
 * code read of Claude Code 2.1.321).
 *
 * Issue #7011 (Matt's M-RX1): each row is built from separate fields only. `url`
 * is the scheme and host WHATWG `URL` reads from `config.url`, or the marker
 * (a stdio `command` is never an address, and `args`, `headers` and `oauth`
 * are never read); `statusText` is a word from the fixed list, so the raw
 * status string is never copied. See `shared/src/mcpStatusFields.ts`.
 */
export function readMcpStatusReply(response: unknown): McpServerStatus[] {
  const data = (response as { response?: unknown } | null)?.response as
    | { mcpServers?: unknown }
    | undefined;
  if (!data || !Array.isArray(data.mcpServers)) {
    throw new Error("mcp_status returned an unexpected payload shape");
  }
  const rows: McpServerStatus[] = [];
  for (const raw of data.mcpServers) {
    const server = raw as {
      name?: unknown;
      status?: unknown;
      config?: { url?: unknown } | null;
    };
    if (typeof server.name !== "string" || server.name.length === 0) continue;
    const rawStatus = typeof server.status === "string" ? server.status : "";
    const status = mapStatus(rawStatus);
    rows.push({
      name: server.name,
      url:
        typeof server.config?.url === "string"
          ? mcpAddressField(server.config.url)
          : MCP_REDACTION_MARKER,
      status,
      statusText: mcpStatusWord(status, rawStatus),
    });
  }
  return classifyHostedServers(rows);
}

function mapStatus(status: string): McpServerStatus["status"] {
  switch (status) {
    case "connected":
      return "connected";
    case "failed":
      return "failed";
    case "needs-auth":
    case "needs_auth":
      return "needs_auth";
    default:
      // "pending", "disabled" and anything new: unknown. The raw string only
      // selects a fixed word ("Pending", "Disabled"), never shown as given.
      return "unknown";
  }
}
