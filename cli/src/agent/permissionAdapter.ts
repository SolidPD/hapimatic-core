// SPDX-License-Identifier: AGPL-3.0-only
import type {
  AgentBackend,
  PermissionRequest,
  PermissionResponse,
} from "./types";
import type { AgentState } from "@/api/types";
import type { ApiSessionClient } from "@/api/apiSession";
import { logger } from "@/ui/logger";
import { deriveToolName } from "@/agent/utils";
import { NO_META_TEARDOWN } from "@/api/rpc/types";
import {
  FOR_EARLIER_REQUEST,
  isForEarlierRequest,
  timeOfRequest,
  type PermissionRpcReply,
} from "@/modules/common/permission/BasePermissionHandler";

interface PermissionResponseMessage {
  id: string;
  approved: boolean;
  decision?: "approved" | "approved_for_session" | "denied" | "abort";
  /** The stored time of the request that was read (#7975). */
  askedAt?: number;
}

function deriveToolInput(request: PermissionRequest): unknown {
  if (request.rawInput !== undefined) {
    return request.rawInput;
  }
  return request.rawOutput;
}

function pickOptionId(
  request: PermissionRequest,
  preferredKinds: string[]
): string | null {
  for (const kind of preferredKinds) {
    const match = request.options.find(option => option.kind === kind);
    if (match) return match.optionId;
  }
  return null;
}

export class PermissionAdapter {
  /** With the time that the state stores for each, taken once (#7975). */
  private readonly pendingRequests = new Map<
    string,
    PermissionRequest & { createdAt: number }
  >();
  private lastCreatedAt = 0;

  constructor(
    private readonly session: ApiSessionClient,
    private readonly backend: AgentBackend
  ) {
    this.backend.onPermissionRequest(request =>
      this.handlePermissionRequest(request)
    );
    this.session.rpcHandlerManager.registerHandler<
      PermissionResponseMessage,
      PermissionRpcReply
    >(
      "permission",
      response => this.handlePermissionResponse(response),
      NO_META_TEARDOWN
    );
  }

  private handlePermissionRequest(request: PermissionRequest): void {
    const createdAt = timeOfRequest(this.lastCreatedAt);
    this.lastCreatedAt = createdAt;
    this.pendingRequests.set(request.id, { ...request, createdAt });

    const toolName = deriveToolName({
      title: request.title,
      kind: request.kind,
      rawInput: request.rawInput,
    });
    const input = deriveToolInput(request);

    this.session.updateAgentState(currentState => ({
      ...currentState,
      requests: {
        ...currentState.requests,
        [request.id]: {
          tool: toolName,
          arguments: input,
          createdAt,
        },
      },
    }));

    logger.debug(
      `[ACP] Permission request queued: ${toolName} (${request.id})`
    );
  }

  private async handlePermissionResponse(
    response: PermissionResponseMessage
  ): Promise<PermissionRpcReply> {
    const pending = this.pendingRequests.get(response.id);
    if (!pending) {
      logger.debug(
        "[ACP] Permission response received for unknown request",
        response.id
      );
      return undefined;
    }
    if (isForEarlierRequest(response.askedAt, pending.createdAt)) {
      return FOR_EARLIER_REQUEST;
    }

    this.pendingRequests.delete(response.id);

    // A No stays a No, whatever its decision says (#7921)
    const { approved, decision: said } = response;
    const decision =
      approved || said === "abort" ? (said ?? "approved") : "denied";
    const toolName = deriveToolName({
      title: pending.title,
      kind: pending.kind,
      rawInput: pending.rawInput,
    });
    const toolInput = deriveToolInput(pending);

    const outcome = this.mapDecisionToOutcome(pending, decision);
    const no = decision === "denied" || !response.approved;
    if (decision === "abort") {
      await this.backend.cancelPrompt(pending.sessionId);
      await this.backend.respondToPermission(pending.sessionId, pending, {
        outcome: "cancelled",
      });
      await this.cancelAll("User aborted");
    } else if (outcome) {
      await this.backend.respondToPermission(
        pending.sessionId,
        pending,
        outcome
      );
      if (outcome.outcome === "cancelled") {
        // The name can be a whole command of several lines
        const step = [...toolName.replace(/\s+/g, " ")].slice(0, 80).join("");
        this.session.sendSessionEvent({
          type: "message",
          message: `${no ? "Refused" : "Not run"}: ${step}. The agent offered no option to ${no ? "refuse" : "allow"}, so the step was cancelled.`,
        });
      }
    }

    this.session.updateAgentState(currentState => {
      const { [response.id]: _, ...remaining } = currentState.requests ?? {};

      const yes = outcome?.outcome === "cancelled" ? "canceled" : "approved";
      const status = no ? "denied" : yes;

      return {
        ...currentState,
        requests: remaining,
        completedRequests: {
          ...currentState.completedRequests,
          [response.id]: {
            tool: toolName,
            arguments: toolInput,
            createdAt: pending.createdAt,
            completedAt: Date.now(),
            status,
            decision,
          },
        },
      } satisfies AgentState;
    });

    logger.debug(
      `[ACP] Permission ${no ? "denied" : "approved"} for ${toolName}`
    );
    return undefined;
  }

  private mapDecisionToOutcome(
    request: PermissionRequest,
    decision: "approved" | "approved_for_session" | "denied" | "abort"
  ): PermissionResponse | null {
    if (decision === "abort") {
      return { outcome: "cancelled" };
    }

    if (decision === "approved_for_session") {
      const optionId = pickOptionId(request, ["allow_always", "allow_once"]);
      return optionId
        ? { outcome: "selected", optionId }
        : { outcome: "cancelled" };
    }

    if (decision === "approved") {
      const optionId = pickOptionId(request, ["allow_once", "allow_always"]);
      return optionId
        ? { outcome: "selected", optionId }
        : { outcome: "cancelled" };
    }

    const optionId = pickOptionId(request, ["reject_once", "reject_always"]);
    return optionId
      ? { outcome: "selected", optionId }
      : { outcome: "cancelled" };
  }

  async cancelAll(reason: string): Promise<void> {
    const pending = Array.from(this.pendingRequests.values());
    this.pendingRequests.clear();

    for (const request of pending) {
      await this.backend.respondToPermission(request.sessionId, request, {
        outcome: "cancelled",
      });
    }

    this.session.updateAgentState(currentState => {
      const pendingRequests = currentState.requests ?? {};
      const completedRequests = { ...currentState.completedRequests };

      for (const [id, request] of Object.entries(pendingRequests)) {
        completedRequests[id] = {
          ...request,
          completedAt: Date.now(),
          status: "canceled",
          reason,
          decision: "abort",
        };
      }

      return {
        ...currentState,
        requests: {},
        completedRequests,
      };
    });
  }
}
