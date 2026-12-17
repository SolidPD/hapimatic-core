// SPDX-License-Identifier: AGPL-3.0-only
import type { CodexSessionConfig } from "../types";
import type { EnhancedMode } from "../loop";
import type { CodexCliOverrides } from "./codexCliOverrides";
import { buildCodexSystemPrompt } from "./systemPrompt";

function resolveApprovalPolicy(
  mode: EnhancedMode
): CodexSessionConfig["approval-policy"] {
  // The accepted approval-policy set is a codex-version-dependent contract: codex >= 0.147.0
  // accepts only `untrusted` | `on-request` | `never` and rejects the removed `on-failure`
  // variant at config-parse. This mirrors the threadId version contract guarded by
  // `checkSupportedCodexVersion` / `CODEX_MIN_SUPPORTED` in `codexMcpClient.ts` (#3060, #3216).
  switch (mode.permissionMode) {
    case "default":
      return "untrusted";
    case "read-only":
      return "never";
    case "safe-yolo":
      return "on-request";
    case "yolo":
      return "never";
    default: {
      throw new Error(`Unknown permission mode: ${mode.permissionMode}`);
    }
  }
}

function resolveSandbox(mode: EnhancedMode): CodexSessionConfig["sandbox"] {
  switch (mode.permissionMode) {
    case "default":
      return "workspace-write";
    case "read-only":
      return "read-only";
    case "safe-yolo":
      return "workspace-write";
    case "yolo":
      return "danger-full-access";
    default: {
      throw new Error(`Unknown permission mode: ${mode.permissionMode}`);
    }
  }
}

export function buildCodexStartConfig(args: {
  message: string;
  mode: EnhancedMode;
  first: boolean;
  mcpServers: Record<string, { command: string; args: string[] }>;
  /** Issue #6458 (A6): this session's Pins gate; required on every start path. */
  pinsEnabled: boolean;
  cliOverrides?: CodexCliOverrides;
  developerInstructions?: string;
}): CodexSessionConfig {
  const approvalPolicy = resolveApprovalPolicy(args.mode);
  const sandbox = resolveSandbox(args.mode);
  const allowCliOverrides = args.mode.permissionMode === "default";
  const cliOverrides = allowCliOverrides ? args.cliOverrides : undefined;
  const resolvedApprovalPolicy = cliOverrides?.approvalPolicy ?? approvalPolicy;
  const resolvedSandbox = cliOverrides?.sandbox ?? sandbox;

  const prompt = args.message;
  const baseInstructions = buildCodexSystemPrompt({
    pinsEnabled: args.pinsEnabled,
  });
  const config: Record<string, unknown> = {
    mcp_servers: args.mcpServers,
    developer_instructions: args.developerInstructions
      ? `${baseInstructions}\n\n${args.developerInstructions}`
      : baseInstructions,
  };
  const startConfig: CodexSessionConfig = {
    prompt,
    sandbox: resolvedSandbox,
    "approval-policy": resolvedApprovalPolicy,
    config,
  };

  // Issue #7281: the gateway model and the native model are exclusive (the spawn
  // guard and the daemon refuse both together); either becomes the thread's model.
  // The effort rides the thread's `config`, never an account folder's config.toml.
  const model = args.mode.model ?? args.mode.nativeModel;
  if (model) {
    startConfig.model = model;
  }
  if (args.mode.nativeReasoningEffort) {
    config.model_reasoning_effort = args.mode.nativeReasoningEffort;
  }

  return startConfig;
}
