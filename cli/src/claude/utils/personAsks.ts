// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Issue #7942: whether Claude Code sends a call to a person. Read from the
 * fields that it publishes on the request (`SDKControlPermissionRequest` of the
 * agent kit), never from the call itself.
 */
import { stripVTControlCharacters } from "node:util";
import type { AskFacts, CanUseToolRequest } from "../sdk/types";

/**
 * Two reasons have no field of their own, only their published sentence
 * (code.claude.com/docs, agent-sdk/permissions and permission-modes).
 */
export const APPROVAL_REASON =
  "Your organization requires approval for this tool";
export const UNREAD_REASON = "Dangerous rm operation not ruled out";

export type AskKind =
  | "person"
  | "removal"
  | "connector"
  | "hook"
  | "unread"
  | "rule"
  | "other";

/** The facts of a request, or none. A field of another shape reads as absent. */
export function readAskFacts(request: CanUseToolRequest): AskFacts | undefined {
  const text = (value: unknown): string =>
    typeof value === "string" ? stripVTControlCharacters(value).trim() : "";
  const rule: unknown = request.matched_ask_rule;
  const facts = {
    matchedAskRule: typeof rule === "object" && rule !== null,
    needsPerson: request.requires_user_interaction === true,
    manualCheck: request.classifier_approvable === false,
    reasonType: text(request.decision_reason_type),
    reason: text(request.decision_reason),
  };
  return Object.values(facts).some(Boolean)
    ? { ...facts, toolUseId: text(request.tool_use_id) }
    : undefined;
}

/**
 * Why the call is asked. The first that fits wins. A person's own ask rule is
 * looked at last, because its mark can ride beside any other: Claude Code keeps
 * the richer question and adds the rule to it.
 */
export function askKind(ask: AskFacts | undefined): AskKind {
  if (!ask) return "other";
  const unread = ask.manualCheck && ask.reason.startsWith(UNREAD_REASON);
  if (ask.needsPerson) return "person";
  if (ask.manualCheck && !unread) return "removal";
  if (ask.reason === APPROVAL_REASON) return "connector";
  if (ask.reasonType === "hook") return "hook";
  if (unread) return "unread";
  if (ask.matchedAskRule || ask.reasonType === "rule") return "rule";
  return "other";
}

const FOR_A_PERSON: AskKind[] = ["person", "removal", "connector", "hook"];

/** True when a person answers such a call, in every mode. */
export function asksAPerson(kind: AskKind): boolean {
  return FOR_A_PERSON.includes(kind);
}

/**
 * The switch: ON unless `HAPI_YOLO_PERSON_ASKS`, trimmed and lower-cased, is
 * `0`, `false`, `no` or `off`. Off, every call is answered as before #7942.
 */
export function personAsksOn(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = env.HAPI_YOLO_PERSON_ASKS?.trim().toLowerCase() ?? "";
  return !["0", "false", "no", "off"].includes(value);
}
