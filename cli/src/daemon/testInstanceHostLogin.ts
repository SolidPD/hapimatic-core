// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The test-instance host-login gate (issue #6940: S3, N2; #7031; epic #6799).
 *
 * A test (worktree) instance uses no login of the node it runs on (#6756). Claude
 * has its own gates for that (`no_bindable_account`, `inherited_store`, #6980's
 * `testInstanceConfigDir`), but before #6940 a codex, gemini or opencode spawn on a
 * test instance ran on the node's own login:
 *
 * - codex with no explicit token and no OpenRouter model gets no `CODEX_HOME`, so it
 *   reads (and may refresh) the node's `~/.codex` ChatGPT login; a bound OpenAI
 *   account points it at a machine-global account folder instead (D3);
 * - gemini always inherits the node's HOME, and gemini-cli reads `~/.gemini` (with
 *   `oauth-personal`, the node's Google login) whatever key it is handed (D2);
 * - opencode inherits the node's HOME and loads `~/.local/share/opencode/auth.json`,
 *   whose sign-in replaces the instance's key and is refreshed in place (D5-1).
 *
 * Before #7031 a spawn of ANY agent, claude included, that asked for a clone ran
 * `gh repo clone` on the node's own GitHub login. A test kind refuses it first, before
 * the per-agent rules, also when the folder already holds files: this gate reads none.
 *
 * On a test kind the rest is an ALLOW-LIST (R8): claude goes on to its own gates,
 * codex runs only on a home the spawn makes for itself (an explicit token or an
 * OpenRouter model, and no bound account folder), and every other agent is refused,
 * gemini, opencode and any harness added to `HARNESS_MANIFESTS` later included. A
 * deny-list would let a new harness through, because the spawner's other harness
 * decisions follow the manifests with a conservative answer for an unknown harness
 * (`harnessGates.ts`, #3126). Every other kind, and a context with no kind reading,
 * gets null: those spawns behave exactly as before (R4).
 *
 * The spawner calls it ONCE, right after the `no_bindable_account` refusal and
 * before every side effect (the pause check, the capacity read, memory admission,
 * the clone, `mkdir`, the worktree and the tmux window). So on a test instance the
 * direct spawn arm's "keeps codex's own default home" branch is never reached for
 * an unbound codex spawn. That note lives here rather than beside the arm, because
 * #4054 rewrites that region. When #4054 lands, the call site passes its resolved
 * codex route instead of `boundCodexHome`, `token` and `model`: on a test kind only
 * the `token` and `openrouter` routes run, and `bound` and `host` are refused (R9).
 *
 * Pure: no I/O. The message names only the agent, the node's hostname and the issue
 * (R5); a token, key or account record never reaches it.
 */
import type { InstanceKind } from "@hapi/protocol/instanceKind";

/** The refusal code a spawn on a test instance gets when it would use a node login. */
export const TEST_INSTANCE_HOST_LOGIN_CODE = "test_instance_host_login";

export interface TestInstanceHostLoginInput {
  /** The spawn's agent (`options.agent ?? "claude"`). */
  agent: string;
  /** This instance's kind (`ctx.instanceKind?.kind`); undefined when there is no reading. */
  kind: InstanceKind | undefined;
  /** A bound OpenAI account's `codexHome` (`providerBinding.codexHome`). */
  boundCodexHome: string | undefined;
  /** The spawn's explicit token (`options.token`), never echoed. */
  token: string | undefined;
  /** The spawn's model (`options.model`): codex's OpenRouter signal on both arms. */
  model: string | undefined;
  /** The repository the spawn asks to clone (`options.cloneRepo`), never echoed. */
  cloneRepo: string | undefined;
  /** The node's hostname, named in the message. */
  host: string;
}

export interface TestInstanceHostLoginRefusal {
  code: typeof TEST_INSTANCE_HOST_LOGIN_CODE;
  errorMessage: string;
}

/**
 * A non-empty string. `checkSpawnArgValues` type-checks codex's `model` but never
 * `token`, so a non-string value over the daemon's local control route must count
 * as absent (and refuse) rather than throw.
 */
function isNonEmptyString(value: unknown): boolean {
  return typeof value === "string" && value.trim() !== "";
}

function codexMessage(host: string): string {
  return `A Codex session on this test instance would run on ${host}'s own Codex login (~/.codex), and a test instance uses no login of the node (#6940): start it with an OpenRouter model after adding an OpenRouter key to this test instance's own settings, or run Codex on ${host}'s real instance. If this is a real instance, check \`hapi instance-kind --json\``;
}

function geminiMessage(host: string): string {
  return `A Gemini session on this test instance would read ${host}'s own Gemini login (~/.gemini), and a test instance uses no login of the node (#6940): run Gemini on ${host}'s real instance`;
}

function opencodeMessage(host: string): string {
  return `An OpenCode session on this test instance would read ${host}'s own OpenCode sign-in and settings (~/.local/share/opencode, ~/.config/opencode), and a test instance uses no login of the node (#6940): run OpenCode on ${host}'s real instance`;
}

/** Short on purpose: a local start shows it in a toast that closes after 5 seconds. */
function cloneMessage(host: string): string {
  return `This test instance cannot clone: it uses no GitHub login of ${host} (#7031). Open a folder that holds the repository.`;
}

function otherAgentMessage(agent: string, host: string): string {
  return `A ${agent} session on this test instance may read ${host}'s own login, and a test instance runs only the harnesses it can keep off the node's logins (#6940): run it on ${host}'s real instance`;
}

/**
 * The refusal for a spawn on a test instance that would use a login of the node, or
 * null when the spawn may go on (any other kind; or, with no clone asked for, claude or a
 * codex spawn on a home it makes for itself).
 */
export function testInstanceHostLoginRefusal(
  input: TestInstanceHostLoginInput
): TestInstanceHostLoginRefusal | null {
  if (input.kind !== "test") return null;
  const { agent, host } = input;
  // Truthiness, as at the spawner's own clone step, so no value it would clone gets by.
  if (input.cloneRepo) return refuse(cloneMessage(host));
  if (agent === "claude") return null;
  if (agent === "codex") {
    // Any value the spawner would bind as CODEX_HOME is refused (D3): the tmux arm
    // binds it over a token or a model.
    const ownHome =
      !input.boundCodexHome &&
      (isNonEmptyString(input.token) || isNonEmptyString(input.model));
    return ownHome ? null : refuse(codexMessage(host));
  }
  if (agent === "gemini") return refuse(geminiMessage(host));
  if (agent === "opencode") return refuse(opencodeMessage(host));
  return refuse(otherAgentMessage(String(agent), host));
}

function refuse(errorMessage: string): TestInstanceHostLoginRefusal {
  return { code: TEST_INSTANCE_HOST_LOGIN_CODE, errorMessage };
}
