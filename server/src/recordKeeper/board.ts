// SPDX-License-Identifier: AGPL-3.0-only
import type { RecordKeeperBoard } from "./config";

/**
 * Board figures for the live record (issue #5975, Task 6, R8).
 *
 * A board shows only for a holder the operator maps in `settings.recordKeeper
 * .boards`. It is read by paged GraphQL over the board's single-select status
 * field (never `gh project item-list`, which silently omitted items on
 * 2026-11-09): non-archived items are the total, items whose status equals the
 * mapping's done value are done.
 *
 * A read counts only when every page answered with `data` and no `errors`. The
 * one exception: `user: null` with a `NOT_FOUND` error whose path is `["user"]`
 * means the owner is an organization, so the read is retried as
 * `organization(login)`. A partial read keeps the caller's last good value.
 * This module never throws and never logs: it returns a fixed outcome kind, and
 * the caller logs each new kind once without the board's owner or number.
 */

export const BOARD_INTERVAL_MS = 30 * 60_000;
/**
 * Older than this, the last good read is left out of the published record (it stays in the state
 * until a new read replaces it) and the chip disappears.
 */
export const BOARD_MAX_AGE_MS = 6 * 3_600_000;
export const BOARD_CALL_TIMEOUT_MS = 15_000;
const GRAPHQL_URL = "https://api.github.com/graphql";
const PAGE_SIZE = 100;

export type BoardOutcome =
  | "ok"
  | "board-unavailable"
  | "board-too-large"
  | "board-timeout"
  | "board-error";

export interface BoardReadResult {
  outcome: BoardOutcome;
  counts: { done: number; total: number } | null;
}

type FetchImpl = (
  input: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body: string;
    signal: AbortSignal;
  }
) => Promise<Response>;

function query(ownerKind: "user" | "organization"): string {
  return `query($login: String!, $number: Int!, $after: String, $field: String!) {
  ${ownerKind}(login: $login) {
    projectV2(number: $number) {
      items(first: ${PAGE_SIZE}, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes {
          isArchived
          fieldValueByName(name: $field) {
            ... on ProjectV2ItemFieldSingleSelectValue { name }
          }
        }
      }
    }
  }
}`;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

type PageResult =
  | { kind: "page"; nodes: unknown[]; next: string | null }
  | { kind: "try-organization" }
  | { kind: "fail"; outcome: Exclude<BoardOutcome, "ok" | "board-too-large"> };

const UNAVAILABLE_TYPES = new Set(["INSUFFICIENT_SCOPES", "FORBIDDEN"]);

async function readPage(
  ownerKind: "user" | "organization",
  board: RecordKeeperBoard,
  after: string | null,
  token: string,
  fetchImpl: FetchImpl,
  timeoutMs: number
): Promise<PageResult> {
  let response: Response;
  let body: unknown;
  try {
    response = await fetchImpl(GRAPHQL_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({
        query: query(ownerKind),
        variables: {
          login: board.owner,
          number: board.number,
          after,
          field: board.statusField,
        },
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    body = await response.json();
  } catch (error) {
    const name = error instanceof Error ? error.name : "";
    return {
      kind: "fail",
      outcome:
        name === "TimeoutError" || name === "AbortError"
          ? "board-timeout"
          : "board-error",
    };
  }
  if (response.status === 401 || response.status === 403) {
    return { kind: "fail", outcome: "board-unavailable" };
  }
  if (!response.ok || !isRecord(body)) {
    return { kind: "fail", outcome: "board-error" };
  }
  const errors = Array.isArray(body.errors) ? body.errors : [];
  const data = isRecord(body.data) ? body.data : null;
  const owner = data ? data[ownerKind] : undefined;
  if (errors.length > 0) {
    const onlyUserNotFound =
      ownerKind === "user" &&
      data !== null &&
      owner === null &&
      errors.every(
        e =>
          isRecord(e) &&
          e.type === "NOT_FOUND" &&
          Array.isArray(e.path) &&
          e.path.length === 1 &&
          e.path[0] === "user"
      );
    if (onlyUserNotFound) return { kind: "try-organization" };
    const unavailable = errors.some(
      e =>
        isRecord(e) &&
        typeof e.type === "string" &&
        UNAVAILABLE_TYPES.has(e.type)
    );
    return {
      kind: "fail",
      outcome: unavailable ? "board-unavailable" : "board-error",
    };
  }
  const project = isRecord(owner) ? owner.projectV2 : null;
  const items = isRecord(project) ? project.items : null;
  if (!isRecord(items)) return { kind: "fail", outcome: "board-unavailable" };
  const pageInfo = isRecord(items.pageInfo) ? items.pageInfo : null;
  if (!pageInfo || !Array.isArray(items.nodes)) {
    return { kind: "fail", outcome: "board-error" };
  }
  const next =
    pageInfo.hasNextPage === true && typeof pageInfo.endCursor === "string"
      ? pageInfo.endCursor
      : null;
  if (pageInfo.hasNextPage === true && next === null) {
    return { kind: "fail", outcome: "board-error" };
  }
  return { kind: "page", nodes: items.nodes, next };
}

async function readAs(
  ownerKind: "user" | "organization",
  board: RecordKeeperBoard,
  token: string,
  fetchImpl: FetchImpl,
  timeoutMs: number
): Promise<BoardReadResult | "try-organization"> {
  let done = 0;
  let total = 0;
  let after: string | null = null;
  for (let page = 0; page < board.maxPages; page++) {
    const result = await readPage(
      ownerKind,
      board,
      after,
      token,
      fetchImpl,
      timeoutMs
    );
    if (result.kind === "try-organization") return "try-organization";
    if (result.kind === "fail")
      return { outcome: result.outcome, counts: null };
    for (const node of result.nodes) {
      if (!isRecord(node)) return { outcome: "board-error", counts: null };
      if (node.isArchived === true) continue;
      total += 1;
      const value = node.fieldValueByName;
      if (isRecord(value) && value.name === board.doneValue) done += 1;
    }
    if (result.next === null) return { outcome: "ok", counts: { done, total } };
    after = result.next;
  }
  return { outcome: "board-too-large", counts: null };
}

/** Read one mapped board's done and total counts. Never throws. */
export async function readBoard(
  board: RecordKeeperBoard,
  opts: { token: string; fetchImpl?: FetchImpl; timeoutMs?: number }
): Promise<BoardReadResult> {
  const fetchImpl = opts.fetchImpl ?? (fetch as unknown as FetchImpl);
  const timeoutMs = opts.timeoutMs ?? BOARD_CALL_TIMEOUT_MS;
  try {
    const asUser = await readAs(
      "user",
      board,
      opts.token,
      fetchImpl,
      timeoutMs
    );
    if (asUser !== "try-organization") return asUser;
    const asOrg = await readAs(
      "organization",
      board,
      opts.token,
      fetchImpl,
      timeoutMs
    );
    return asOrg === "try-organization"
      ? { outcome: "board-error", counts: null }
      : asOrg;
  } catch {
    return { outcome: "board-error", counts: null };
  }
}
