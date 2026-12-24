// SPDX-License-Identifier: MIT AND AGPL-3.0-only
import axios from "axios";
import type {
  AgentState,
  CreateMachineResponse,
  CreateSessionResponse,
  DaemonState,
  Machine,
  MachineMetadata,
  Metadata,
  Session,
} from "@/api/types";
import {
  AgentStateSchema,
  CreateMachineResponseSchema,
  CreateSessionResponseSchema,
  DaemonStateSchema,
  MachineMetadataSchema,
  MetadataSchema,
} from "@/api/types";
import { configuration } from "@/configuration";
import { getAuthToken } from "@/api/auth";
import { ApiMachineClient } from "./apiMachine";
import { ApiSessionClient, type ApiSessionClientOptions } from "./apiSession";
import {
  ClaudeModelsResponseSchema,
  RUNNER_REFUSED,
  type ClaudeModelsResponse,
  type HarnessSignal,
  type RunnerAttachInfo,
} from "@hapi/protocol";

/**
 * Issue #6647 (R3): the hub refused this runner's attach (`409
 * runner-refused`). `reason` and `message` are the hub's own; the command
 * entry prints the message and exits non-zero. No socket is opened after it.
 */
export class RunnerRefusedError extends Error {
  readonly reason: string;
  readonly sessionId: string | null;

  constructor(reason: string, message: string, sessionId: string | null) {
    super(message);
    this.name = "RunnerRefusedError";
    this.reason = reason;
    this.sessionId = sessionId;
  }
}

/** The `RunnerRefusedError` for a 409 `runner-refused` answer, else null. */
function runnerRefusalOf(error: unknown): RunnerRefusedError | null {
  if (!axios.isAxiosError(error) || error.response?.status !== 409) {
    return null;
  }
  const data: unknown = error.response.data;
  if (typeof data !== "object" || data === null) return null;
  const body = data as Record<string, unknown>;
  if (body.error !== RUNNER_REFUSED) return null;
  const reason = typeof body.reason === "string" ? body.reason : "unknown";
  const message =
    typeof body.message === "string" && body.message.length > 0
      ? body.message
      : `The hub refused this runner (${RUNNER_REFUSED}: ${reason}).`;
  const sessionId = typeof body.sessionId === "string" ? body.sessionId : null;
  return new RunnerRefusedError(reason, message, sessionId);
}

/** Issue #7428: a start of Claude Code waits this long for the hub's list. */
const CLAUDE_MODELS_TIMEOUT_MS = 4_000;

/**
 * Issue #7428: the hub's Claude model list, asked for one model id (the hub
 * looks at Anthropic once when its list lacks it). `null` on any fault: a start
 * never fails on this.
 */
export async function fetchClaudeModels(
  forId: string
): Promise<ClaudeModelsResponse | null> {
  try {
    const response = await axios.get(
      `${configuration.serverUrl}/cli/claude/models`,
      {
        params: { for: forId },
        headers: { Authorization: `Bearer ${getAuthToken()}` },
        timeout: CLAUDE_MODELS_TIMEOUT_MS,
        signal: AbortSignal.timeout(CLAUDE_MODELS_TIMEOUT_MS),
      }
    );
    const parsed = ClaudeModelsResponseSchema.safeParse(response.data);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export class ApiClient {
  static async create(): Promise<ApiClient> {
    return new ApiClient(getAuthToken());
  }

  private constructor(private readonly token: string) {}

  /**
   * Attach to (or create) the session record. `deliveryFloorSeq` is the seq
   * after which this wrapper takes delivery of user messages (#4682), or
   * `null` from an older server that does not send it.
   */
  async getOrCreateSession(opts: {
    tag: string;
    metadata: Metadata;
    state: AgentState | null;
    /** Issue #6647 (R1): this attach's runner id and process id. */
    runner?: RunnerAttachInfo;
  }): Promise<{ session: Session; deliveryFloorSeq: number | null }> {
    let response;
    try {
      response = await axios.post<CreateSessionResponse>(
        `${configuration.serverUrl}/cli/sessions`,
        {
          tag: opts.tag,
          metadata: opts.metadata,
          agentState: opts.state,
          ...(opts.runner ? { runner: opts.runner } : {}),
        },
        {
          headers: {
            Authorization: `Bearer ${this.token}`,
            "Content-Type": "application/json",
          },
          timeout: 60_000,
        }
      );
    } catch (error) {
      throw runnerRefusalOf(error) ?? error;
    }

    const parsed = CreateSessionResponseSchema.safeParse(response.data);
    if (!parsed.success) {
      throw new Error("Invalid /cli/sessions response");
    }

    const raw = parsed.data.session;

    const metadata = (() => {
      if (raw.metadata == null) return null;
      const parsedMetadata = MetadataSchema.safeParse(raw.metadata);
      return parsedMetadata.success ? parsedMetadata.data : null;
    })();

    const agentState = (() => {
      if (raw.agentState == null) return null;
      const parsedAgentState = AgentStateSchema.safeParse(raw.agentState);
      return parsedAgentState.success ? parsedAgentState.data : null;
    })();

    const session: Session = {
      id: raw.id,
      namespace: raw.namespace,
      seq: raw.seq,
      createdAt: raw.createdAt,
      updatedAt: raw.updatedAt,
      active: raw.active,
      activeAt: raw.activeAt,
      metadata,
      metadataVersion: raw.metadataVersion,
      agentState,
      agentStateVersion: raw.agentStateVersion,
      thinking: raw.thinking,
      thinkingAt: raw.thinkingAt,
      todos: raw.todos,
      permissionMode: raw.permissionMode,
      modelMode: raw.modelMode,
    };
    return {
      session,
      deliveryFloorSeq: parsed.data.deliveryFloorSeq ?? null,
    };
  }

  async getOrCreateMachine(opts: {
    machineId: string;
    metadata: MachineMetadata;
    daemonState?: DaemonState;
  }): Promise<Machine> {
    const response = await axios.post<CreateMachineResponse>(
      `${configuration.serverUrl}/cli/machines`,
      {
        id: opts.machineId,
        metadata: opts.metadata,
        daemonState: opts.daemonState ?? null,
      },
      {
        headers: {
          Authorization: `Bearer ${this.token}`,
          "Content-Type": "application/json",
        },
        timeout: 60_000,
      }
    );

    const parsed = CreateMachineResponseSchema.safeParse(response.data);
    if (!parsed.success) {
      throw new Error("Invalid /cli/machines response");
    }

    const raw = parsed.data.machine;

    const metadata = (() => {
      if (raw.metadata == null) return null;
      const parsedMetadata = MachineMetadataSchema.safeParse(raw.metadata);
      return parsedMetadata.success ? parsedMetadata.data : null;
    })();

    const daemonState = (() => {
      if (raw.daemonState == null) return null;
      const parsedDaemonState = DaemonStateSchema.safeParse(raw.daemonState);
      return parsedDaemonState.success ? parsedDaemonState.data : null;
    })();

    return {
      id: raw.id,
      seq: raw.seq,
      createdAt: raw.createdAt,
      updatedAt: raw.updatedAt,
      active: raw.active,
      activeAt: raw.activeAt,
      metadata,
      metadataVersion: raw.metadataVersion,
      daemonState,
      daemonStateVersion: raw.daemonStateVersion,
    };
  }

  sessionSyncClient(
    session: Session,
    options?: ApiSessionClientOptions
  ): ApiSessionClient {
    return new ApiSessionClient(this.token, session, options);
  }

  machineSyncClient(machine: Machine): ApiMachineClient {
    return new ApiMachineClient(this.token, machine);
  }

  async updateMcpStatus(
    status: import("@hapi/protocol").McpStatusUpdate
  ): Promise<void> {
    await axios.post(`${configuration.serverUrl}/cli/mcp-status`, status, {
      headers: {
        Authorization: `Bearer ${this.token}`,
        "Content-Type": "application/json",
      },
      timeout: 10_000,
    });
  }

  /**
   * Issue #6171: per-server MCP RAM (the daemon's sampler) or context cost (a
   * session's turn-end reply) for the New Session picker. Names and numbers
   * only: never argv, environ or a URL.
   */
  async updateMcpCosts(
    update: import("@hapi/protocol/schemas").McpCostsUpdate
  ): Promise<void> {
    await axios.post(`${configuration.serverUrl}/cli/mcp-costs`, update, {
      headers: {
        Authorization: `Bearer ${this.token}`,
        "Content-Type": "application/json",
      },
      timeout: 10_000,
    });
  }

  /**
   * Issue #6550: post one harness signal for a session. `sessionId` is the
   * Hapimatic session id (`session.client.sessionId`), never the Claude id. It
   * never throws and never retries (the reporter retries): it returns the HTTP
   * status and the body's `code`, or `{status: 0}` on a network error.
   */
  async postHarnessSignal(
    sessionId: string,
    body: HarnessSignal
  ): Promise<{ status: number; code?: string }> {
    try {
      const response = await axios.post(
        `${configuration.serverUrl}/cli/sessions/${encodeURIComponent(sessionId)}/harness-signals`,
        body,
        {
          headers: {
            Authorization: `Bearer ${this.token}`,
            "Content-Type": "application/json",
          },
          timeout: 5_000,
          validateStatus: () => true,
        }
      );
      const data: unknown = response.data;
      const code =
        data && typeof data === "object" && "code" in data
          ? (data as { code?: unknown }).code
          : undefined;
      return typeof code === "string"
        ? { status: response.status, code }
        : { status: response.status };
    } catch {
      return { status: 0 };
    }
  }
}
