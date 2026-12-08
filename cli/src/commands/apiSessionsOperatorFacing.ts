// SPDX-License-Identifier: AGPL-3.0-only
/**
 * `hapi api sessions operator-facing <id-or-tag> on|off` (issue #7225, R8): mark
 * a session operator-facing, or clear the mark, so the Pins turn check treats its
 * asks as the operator's (it is nudged to pin them, and an unpinned strong ask
 * becomes a Detected pin). It lives beside `api.ts` because that file is at its
 * 1,500-line limit; `api.ts` only dispatches to it.
 *
 * It sends `PUT /cli/sessions/<id-or-tag>/operator-facing` with the CLI token as
 * bearer (the `/cli` route resolves an id or a tag and reaches a session on
 * another node), body `{"operatorFacing": true}` for `on` and `null` for `off`,
 * and stamps the calling session the way `hapi api sessions send` does:
 * `X-Hapi-Session-Id` from `HAPI_SESSION_ID`. Anyone may set the mark, the
 * session itself included (`hapi api sessions operator-facing "$HAPI_SESSION_ID"
 * on`). A clear is applied only for the session's starting PM, so `off` from a
 * terminal outside any session sends no caller and is refused 403; the
 * operator clears through the JWT route instead (ruling XD4, documented in
 * docs/internal/architecture/sessions.md), never through a fallback here.
 */
import axios from "axios";
import { configuration } from "@/configuration";
import { writeStdout } from "@/utils/stdout";
import { resolveCliApiToken } from "./cliAuth";

export const SESSIONS_OPERATOR_FACING_USAGE =
  "Usage: hapi api sessions operator-facing <id-or-tag> on|off";

/** The two arguments after `operator-facing`: the session and `on` or `off`, nothing else. */
export function parseSessionsOperatorFacingArgs(
  args: readonly string[]
):
  | { ok: true; target: string; value: true | null }
  | { ok: false; error: string } {
  const [target, word, ...rest] = args;
  if (!target || !word || rest.length > 0) {
    return { ok: false, error: SESSIONS_OPERATOR_FACING_USAGE };
  }
  if (word === "on") return { ok: true, target, value: true };
  if (word === "off") return { ok: true, target, value: null };
  return { ok: false, error: SESSIONS_OPERATOR_FACING_USAGE };
}

/** A route answer: its status and parsed body. */
export type OperatorFacingAnswer = { status: number; data: unknown };

export type SessionsOperatorFacingDeps = {
  /** The calling session's `HAPI_SESSION_ID`, when the verb runs inside a session. */
  callerTag?: string;
  /** Send the write; injected so tests make no request (cli/CLAUDE.md, no module mocks). */
  put: (
    path: string,
    body: { operatorFacing: true | null },
    headers: Record<string, string>
  ) => Promise<OperatorFacingAnswer>;
};

/** Send the mark, naming the calling session when there is one. */
export function runSessionsOperatorFacing(
  target: string,
  value: true | null,
  deps: SessionsOperatorFacingDeps
): Promise<OperatorFacingAnswer> {
  const headers: Record<string, string> = deps.callerTag
    ? { "X-Hapi-Session-Id": deps.callerTag }
    : {};
  return deps.put(
    `/cli/sessions/${encodeURIComponent(target)}/operator-facing`,
    { operatorFacing: value },
    headers
  );
}

/** The text to print for a refused answer: the server's own words, else its status. */
export function operatorFacingRefusalText(
  answer: OperatorFacingAnswer
): string {
  const body = answer.data as { error?: unknown; code?: unknown } | null;
  const error = typeof body?.error === "string" ? body.error : null;
  const code = typeof body?.code === "string" ? ` (${body.code})` : "";
  return `${error ?? `The server answered ${answer.status}`}${code}`;
}

/** The `hapi api sessions operator-facing` action. */
export async function handleSessionsOperatorFacing(
  args: string[]
): Promise<void> {
  const parsed = parseSessionsOperatorFacingArgs(args);
  if (!parsed.ok) {
    console.error(parsed.error);
    process.exit(1);
  }
  const resolution = await resolveCliApiToken();
  if (resolution.kind !== "env" && resolution.kind !== "settings") {
    console.error(
      "No CLI token: set CLI_API_TOKEN, or run this on the node whose settings.json holds it."
    );
    process.exit(1);
  }
  // A settings token goes only to the loopback server the URL names (no proxy,
  // no redirect), as authenticateCli sends it.
  const transport =
    resolution.kind === "settings"
      ? { proxy: false as const, maxRedirects: 0 }
      : {};
  const answer = await runSessionsOperatorFacing(parsed.target, parsed.value, {
    callerTag: process.env.HAPI_SESSION_ID || undefined,
    put: async (path, body, headers) => {
      const resp = await axios.put(`${configuration.serverUrl}${path}`, body, {
        headers: {
          Authorization: `Bearer ${resolution.token}`,
          "Content-Type": "application/json",
          ...headers,
        },
        timeout: 30_000,
        validateStatus: () => true,
        ...transport,
      });
      return { status: resp.status, data: resp.data };
    },
  });
  if (answer.status >= 400) {
    console.error(operatorFacingRefusalText(answer));
    process.exit(1);
  }
  writeStdout(JSON.stringify(answer.data, null, 2));
}
