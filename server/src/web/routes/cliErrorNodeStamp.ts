// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Issue #6162 (R8, M-6): name this node in the `error_logs` row of a session's
 * OAuth-refresh death. The CLI's `ApiErrorDetector` reports it as an
 * `api-error` row with `context.oauthRefreshDead: true` and the bound account's
 * uuid, but the CLI does not know the node label, and `createCliRoutes` has no
 * node identity of its own. The route passes the report through here before it
 * creates the row: the message gains an "on <node>: " prefix and the context
 * gains `nodeId` / `nodeLabel`. No email is added.
 *
 * Every other report passes through unchanged, and so does one whose stamped
 * context would exceed the route's 2,000-character context limit (the row
 * keeps the account and loses only the node) or whose context is not a JSON
 * object. Pure; never throws.
 */

/** The route's own caps (`cliErrorReportSchema`). */
export const CLI_ERROR_MESSAGE_MAX = 2000;
export const CLI_ERROR_CONTEXT_MAX = 2000;

export type LocalNodeRef = { nodeId: string; nodeLabel: string };

export function stampOAuthDeathNode(
  report: { message: string; context: string | null },
  node: LocalNodeRef | null
): { message: string; context: string | null } {
  if (!node || report.context === null) return report;
  let parsed: unknown;
  try {
    parsed = JSON.parse(report.context);
  } catch {
    return report;
  }
  if (
    !parsed ||
    typeof parsed !== "object" ||
    Array.isArray(parsed) ||
    (parsed as Record<string, unknown>).oauthRefreshDead !== true
  ) {
    return report;
  }
  const context = JSON.stringify({
    ...(parsed as Record<string, unknown>),
    nodeId: node.nodeId,
    nodeLabel: node.nodeLabel,
  });
  if (context.length > CLI_ERROR_CONTEXT_MAX) return report;
  return {
    message: `on ${node.nodeLabel}: ${report.message}`.slice(
      0,
      CLI_ERROR_MESSAGE_MAX
    ),
    context,
  };
}
