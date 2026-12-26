// SPDX-License-Identifier: AGPL-3.0-only
import { ApiError, isOwnerOnlyAnswer } from "@/api/client";

/**
 * Pull the server's human message out of an `ApiError`.
 *
 * Shared by the admin mutation hooks (`useVmJobActions`,
 * `useExtensionPrefActions`) that surface a server rejection to the user.
 *
 * `ApiError.body` is the raw response TEXT (not a parsed object) and `.message`
 * is the `HTTP <status> <statusText>: <body>` composite — neither is presentable
 * on its own. The admin routes return a JSON `{ error }` body (e.g. the
 * admin-VM `buildJob` allowlist rejection, the deprovision typed-subdomain
 * mismatch, an expired confirmation token, or the extension-prefs
 * `required_at_build` / `unknown_extension` rejections); prefer that verbatim
 * message, appending the error `code` when present. Fall back to the code / raw
 * message for a non-JSON or empty body.
 *
 * A non-`ApiError` value degrades to its `Error.message` (or `String(err)`).
 */
export function apiErrorMessage(err: unknown): string {
  if (!(err instanceof ApiError)) {
    return err instanceof Error ? err.message : String(err);
  }
  const refusal = ownerRefusal(err);
  if (refusal) return refusal;
  const serverMessage = apiErrorServerMessage(err);
  if (serverMessage) {
    return err.code ? `${serverMessage} (${err.code})` : serverMessage;
  }
  return err.code ? `${err.message} (${err.code})` : err.message;
}

/**
 * The hub's sentence when it refuses anybody but its owner (#7566), as it stands and
 * with no code behind it, else `undefined`: any other failure keeps the page's line.
 */
export function ownerRefusal(err: unknown): string | undefined {
  return err instanceof ApiError && isOwnerOnlyAnswer(err.status, err.code)
    ? apiErrorServerMessage(err)
    : undefined;
}

/**
 * The server's own message in an `ApiError`'s JSON `{ error }` body, verbatim,
 * or `undefined` when there is none (not an `ApiError`, no body, a non-JSON
 * body, or no string `error`). Issue #6617 (D7-1): the permission-mode picker
 * shows it as is. It never appends the `code`, because `request()` fills `code`
 * from the same `error` string when the body has no `code` field, and
 * {@link apiErrorMessage} would then show the text twice.
 */
export function apiErrorServerMessage(err: unknown): string | undefined {
  if (!(err instanceof ApiError) || !err.body) return undefined;
  try {
    const parsed = JSON.parse(err.body) as { error?: unknown };
    return typeof parsed.error === "string" && parsed.error.length > 0
      ? parsed.error
      : undefined;
  } catch {
    // Non-JSON body: no server message.
    return undefined;
  }
}

/**
 * What a page shows for a failed action: the hub's sentence for a refusal
 * ({@link ownerRefusal}), else the error's own text (#7690).
 */
export function actionErrorText(error: unknown, fallback: string): string {
  return (
    ownerRefusal(error) ?? (error instanceof Error ? error.message : fallback)
  );
}

/**
 * What a page shows for a failure (#7000): the hub's own sentence as it is, else
 * the error's message, else `fallback`.
 */
export function failureSentence(err: unknown, fallback: string): string {
  return (
    apiErrorServerMessage(err) ??
    (err instanceof Error ? err.message : fallback)
  );
}

/**
 * #7694: another machine's own sentence when no machine of the caller's name is
 * online there, verbatim, else `undefined`. A start's refusal carries it as
 * `message`, not `error`, so {@link apiErrorServerMessage} does not see it.
 */
export function namespaceMismatchMessage(err: unknown): string | undefined {
  if (!(err instanceof ApiError) || err.code !== "namespace_mismatch") {
    return undefined;
  }
  try {
    const { message } = JSON.parse(err.body ?? "") as { message?: unknown };
    return typeof message === "string" && message ? message : undefined;
  } catch {
    return undefined;
  }
}
