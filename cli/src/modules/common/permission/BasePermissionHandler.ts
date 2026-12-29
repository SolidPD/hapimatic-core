// SPDX-License-Identifier: AGPL-3.0-only
import type { AgentState } from "@/api/types";
import { NO_META_TEARDOWN } from "@/api/rpc/types";
import type { CapabilityMeta } from "@/api/rpc/types";
import { PERMISSION_META } from "@/api/rpc/capabilityMeta";

// issue #3742: `registerHandler`'s `meta` argument is now required, so this
// local structural duck-type must carry it too — otherwise the real
// `RpcHandlerManager` (three required args) is no longer assignable to this
// two-arg shape and every `PermissionHandlerClient` supplier fails `typecheck:cli`.
// The `permission` handler is a no-meta capability at B-time (its meta content is
// Sub-Issue E), so its one call site passes the sentinel.
type RpcHandlerManagerLike = {
  registerHandler<TRequest = unknown, TResponse = unknown>(
    method: string,
    handler: (params: TRequest) => Promise<TResponse> | TResponse,
    meta: CapabilityMeta | typeof NO_META_TEARDOWN
  ): void;
};

export type PermissionHandlerClient = {
  rpcHandlerManager: RpcHandlerManagerLike;
  updateAgentState: (handler: (state: AgentState) => AgentState) => void;
};

export type PendingPermissionRequest<TResult> = {
  /** The time that the state stores for this request, taken once (#7975). */
  createdAt: number;
  resolve: (value: TResult) => void;
  reject: (error: Error) => void;
  toolName: string;
  input: unknown;
  /** Claude Code sent the call to a person (#7942): a yes counts once. */
  person?: boolean;
};

export type PermissionCompletion = {
  status: "approved" | "denied" | "canceled";
  reason?: string;
  mode?: string;
  decision?: "approved" | "approved_for_session" | "denied" | "abort";
  allowTools?: string[];
  answers?: Record<string, string[]>;
  /** The hub knew a session approved (`X-Hapi-Session-Id`, #6606 R18). */
  answeredBy?: "session";
  /**
   * Set when an approval is declined because its answer set failed the check
   * (#6606 R13): the reason, which the "permission" RPC returns to the hub so
   * that the caller is told (#6606 round 9, F4).
   */
  answersDeclined?: string;
};

/**
 * What the "permission" RPC returns: a declined answer set, an answer that was
 * meant for an earlier request (`earlier`, #7975), or nothing.
 */
export type PermissionRpcReply =
  | { declined: true; reason: string; earlier?: true }
  | undefined;

/** The reply to an answer that was dropped, so that the hub can say so. */
export const FOR_EARLIER_REQUEST: PermissionRpcReply = {
  declined: true,
  reason: "it belonged to an earlier request",
  earlier: true,
};

/**
 * The time of a new request, which with its id names it (#7975): always later
 * than `last`, the time of the request before it in this session, because an
 * agent can ask twice under one id within one millisecond.
 */
export function timeOfRequest(last: number): number {
  return Math.max(Date.now(), last + 1);
}

/**
 * Whether an answer was given to an earlier request with the same id (#7975):
 * it carries the stored time of the request that was read, and that is not the
 * stored time of the one that waits. Both are one value of this session, so no
 * clock is read here. An answer with no time (the page) names none.
 */
export function isForEarlierRequest(
  askedAt: number | undefined,
  createdAt: number
): boolean {
  return askedAt !== undefined && askedAt !== createdAt;
}

export type CancelPendingRequestOptions = {
  completedReason: string;
  rejectMessage: string;
};

export abstract class BasePermissionHandler<
  TResponse extends { id: string; askedAt?: number },
  TResult,
> {
  protected readonly pendingRequests = new Map<
    string,
    PendingPermissionRequest<TResult>
  >();
  protected readonly client: PermissionHandlerClient;
  private lastCreatedAt = 0;

  protected constructor(client: PermissionHandlerClient) {
    this.client = client;
    this.setupRpcHandler();
  }

  protected abstract handlePermissionResponse(
    response: TResponse,
    pending: PendingPermissionRequest<TResult>
  ): PermissionCompletion;

  protected abstract handleMissingPendingResponse(response: TResponse): void;

  protected onRequestRegistered(
    _id: string,
    _toolName: string,
    _input: unknown
  ): void {}

  protected onResponseReceived(_response: TResponse): void {}

  protected addPendingRequest(
    id: string,
    toolName: string,
    input: unknown,
    handlers: {
      resolve: (value: TResult) => void;
      reject: (error: Error) => void;
      person?: boolean;
    }
  ): void {
    // Once: the change below runs again when the hub's reply was lost, and a
    // later time would kill the button that is out already (#7975).
    const createdAt = timeOfRequest(this.lastCreatedAt);
    this.lastCreatedAt = createdAt;
    this.pendingRequests.set(id, { ...handlers, toolName, input, createdAt });
    this.onRequestRegistered(id, toolName, input);
    this.client.updateAgentState(currentState => ({
      ...currentState,
      requests: {
        ...currentState.requests,
        [id]: {
          tool: toolName,
          arguments: input,
          createdAt,
        },
      },
    }));
  }

  protected finalizeRequest(
    id: string,
    completion: PermissionCompletion
  ): void {
    this.client.updateAgentState(currentState => {
      const request = currentState.requests?.[id];
      if (!request) return currentState;

      const nextRequests = { ...currentState.requests };
      delete nextRequests[id];

      return {
        ...currentState,
        requests: nextRequests,
        completedRequests: {
          ...currentState.completedRequests,
          [id]: {
            ...request,
            completedAt: Date.now(),
            status: completion.status,
            reason: completion.reason,
            mode: completion.mode,
            decision: completion.decision,
            allowTools: completion.allowTools,
            answers: completion.answers,
            ...(completion.answeredBy
              ? { answeredBy: completion.answeredBy }
              : {}),
          },
        },
      };
    });
  }

  protected cancelPendingRequests(options: CancelPendingRequestOptions): void {
    for (const [, pending] of this.pendingRequests.entries()) {
      pending.reject(new Error(options.rejectMessage));
    }
    this.pendingRequests.clear();

    this.client.updateAgentState(currentState => {
      const pendingRequests = currentState.requests || {};
      const completedRequests = { ...currentState.completedRequests };

      for (const [id, request] of Object.entries(pendingRequests)) {
        completedRequests[id] = {
          ...request,
          completedAt: Date.now(),
          status: "canceled",
          reason: options.completedReason,
        };
      }

      return {
        ...currentState,
        requests: {},
        completedRequests,
      };
    });
  }

  private setupRpcHandler(): void {
    this.client.rpcHandlerManager.registerHandler<
      TResponse,
      PermissionRpcReply
    >(
      "permission",
      async response => {
        const pending = this.pendingRequests.get(response.id);

        if (!pending) {
          this.handleMissingPendingResponse(response);
          return;
        }

        // Before anything keeps the answer under this id.
        if (isForEarlierRequest(response.askedAt, pending.createdAt)) {
          return FOR_EARLIER_REQUEST;
        }

        this.onResponseReceived(response);
        this.pendingRequests.delete(response.id);

        const completion = this.handlePermissionResponse(response, pending);
        this.finalizeRequest(response.id, completion);
        return completion.answersDeclined === undefined
          ? undefined
          : { declined: true, reason: completion.answersDeclined };
      },
      PERMISSION_META
    );
  }
}
