// SPDX-License-Identifier: AGPL-3.0-only
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  NativeAnthropicStoredAccountSchema,
  SIGN_IN_WARNING_LEAD_MS,
  StoredAccountSchema,
  carrySignInDeaths,
  resolveSignInDeadline,
  signInDeadline,
  type NativeAnthropicStoredAccount,
} from "@hapi/protocol";
import { isTenantVm } from "@hapi/protocol/tenantMode";
import {
  buildAuthorizeUrl,
  exchangeCodeForTokens,
  fetchOauthProfile,
  generatePkce,
  OauthLoginError,
  type FetchLike,
} from "./anthropicOauthLoginClient";
import {
  toRedactedAccount,
  type AccountService,
  type RedactedAccount,
} from "./accountService";
import {
  readFolderDeadline,
  readFolderSignInAt,
  syncIsolatedCredentials,
  writeSignInMarker,
  type FreshOauthToken,
  type IsolatedCredentialsSyncOptions,
} from "./isolatedCredentialsSync";
import {
  NOT_AN_AUTHORIZATION_CODE_MSG,
  startClaudeNativeSignIn,
  validatePastedCode,
  type ClaudeNativeSignIn,
  type FailedNativeSignIn,
  type NetworkErrorCode,
  type StartClaudeNativeSignIn,
} from "./claudeNativeSignIn";
import {
  RE_SIGN_NOT_LANDED_MSG,
  RE_SIGN_IDENTITY_MSG,
  RE_SIGN_PENDING_MSG,
  RE_SIGN_SAVE_MSG,
  folderLanding,
  describeIdentityChange,
  errorKind,
  canonicalNativeRecord,
  readNativeSignInState,
  readReplacedFolderFacts,
  recordNeedsRenewing,
  reSignBaseline,
  reSignOffer,
  removeSignInDir,
  storedNativeRecords,
  usedConfigDirs,
  type ReSignBaseline,
  type ReSignIdentityChange,
  type ReSignLanding,
  type ReplacedFolderFacts,
} from "./nativeSignInState";
import { findClaudePath } from "../utils/mcpPoller";

/**
 * Server-side orchestrator for web-initiated OAuth login (issue #1263).
 *
 * Holds the short-lived PKCE state across the two-step flow (`start` → user
 * authenticates in a browser → `complete`), exchanges the pasted code for
 * tokens, resolves identity, and persists a new `StoredAccount` via
 * `AccountService.add()`. The PKCE `code_verifier` NEVER leaves this process and
 * NEVER appears in a response.
 *
 * Option B (see issue #1263 directive KD2): the flow + persist run server-side
 * and the persist mirrors the shipped `AccountService.delete()` lockless-index
 * tradeoff. (A daemon-control bridge DOES exist since #1805 —
 * `server/src/utils/daemonControlClient.ts` reads `<HAPI_HOME>/daemon.state.json`
 * for `httpPort`/`controlToken` and POSTs to `127.0.0.1:<httpPort>` — so do not
 * rule out a daemon bridge on this comment's former "no bridge" authority; it is
 * simply not needed for this server-side login flow. Rewritten by #3806,
 * [ER 2026-09-19: NEW-3806-13].) The
 * per-account file is the source of truth; a rare index write-race only delays
 * the cli `TokenRefreshService`'s PROACTIVE refresh of the new account — binding
 * it (which reads the per-account file directly) repairs the index via the
 * reactive refresh path.
 */

/** In-flight login state. Never leaves the server process. */
interface PendingLogin {
  state: string;
  verifier: string;
  /** Unix epoch ms. */
  expiresAt: number;
}

/** RR4: 5-minute single-use window for a login attempt. */
const LOGIN_TTL_MS = 5 * 60 * 1000;

/**
 * #4349: the error code every Hapimatic-driven sign-in path answers on a TENANT VM — the customer
 * signs in inside the VM with the unmodified binary's own `/login` instead ({@link
 * AccountLoginService.startInVm}).
 */
export const IN_VM_SIGN_IN_REQUIRED = "in_vm_sign_in_required";

/** #4349: how long a started in-VM sign-in stays registrable (the user runs `/login` meanwhile). */
const IN_VM_LOGIN_TTL_MS = 30 * 60 * 1000;

/** #6211: how long a repeat `completeInVm` of a finished sign-in answers the same. */
const IN_VM_REPEAT_COMPLETE_WINDOW_MS = 60 * 1000;

/**
 * #6211: live paste sign-in children across this server. Past it a start gets no link, and the
 * client shows an error with Try again. Each child can live 15 minutes in the server's own cgroup, outside
 * the sessions' memory slice, and the per-namespace rate limits do not bound the total.
 */
const IN_VM_MAX_LIVE_SIGN_INS = 8;

/**
 * #6211: `HAPI_TENANT_PASTE_SIGNIN=0` (or false/no/off) turns the paste sign-in off; the client then
 * shows an error with Try again, and no user is sent to a terminal (M-SIGNIN). Read per start from the server's env, which `~/.config/hapimatic/env` sets at unit start, so a change needs a server restart.
 */
function pasteSignInEnabled(env: NodeJS.ProcessEnv): boolean {
  const flag = (env.HAPI_TENANT_PASTE_SIGNIN ?? "").toLowerCase();
  return !(flag === "0" || flag === "false" || flag === "no" || flag === "off");
}

/** #4349: an in-VM sign-in waiting for the binary to write its identity into the new dir. */
interface PendingInVmLogin {
  accountUuid: string;
  configDir: string;
  /** The namespace that started it; only that namespace resumes it. */
  owner: string;
  /** Unix epoch ms. */
  expiresAt: number;
  /** #6211: the running `claude auth login` behind the paste sign-in, when one could start. */
  signIn?: ClaudeNativeSignIn;
  /** #6211: a child on its way up, which a concurrent start joins rather than doubling. */
  signInStarting?: Promise<void>;
  /**
   * #5354 (R1): set when this sign-in renews an EXISTING native account in its own folder
   * (`accountUuid` and `configDir` are then that record's). Such an entry never registers a new
   * record and never removes its folder (R12).
   */
  reSign?: ReSignTarget;
}

/** #5354 (R1): what a re-sign in place renews, fixed when it starts. */
interface ReSignTarget {
  identityAccountUuid: string;
  emailAddress: string;
  /** The folder's sign-in state at the start. */
  baseline: ReSignBaseline;
  /** The unreadable-identity line was logged for this re-sign. */
  identityWarned?: boolean;
}

export type InVmLoginStartResult = {
  loginToken: string;
  accountUuid: string;
  configDir: string;
  /** For operators and support only (M-SIGNIN): the terminal command; no user surface shows it. */
  command: string;
  /**
   * #6211: the sign-in page of the unmodified binary running for this sign-in. Absent when it could
   * not start (kill switch, binary missing, no URL parsed); the client checks once, then shows Try again.
   */
  authorizeUrl?: string;
  /** #5354: present on a re-sign: the account being signed in again, and its email for the title. */
  reSignAccountUuid?: string;
  emailAddress?: string;
};

type InVmSignInSucceeded = {
  ok: true;
  account: RedactedAccount;
  identityChanged?: ReSignIdentityChange;
};

export type InVmLoginCompleteResult =
  | InVmSignInSucceeded
  | {
      ok: false;
      code:
        | "not_signed_in"
        | "expired_state"
        | "already_added"
        | "exchange_failed"
        | "invalid_request";
      error: string;
      /** #5354 (R15): on `already_added`, the existing account whose sign-in needs renewing. */
      reSignAccountUuid?: string;
      stuck?: "store" | "identity"; // SF1: a landed re-sign this VM cannot finish yet
    };

export type InVmCodeSubmitResult =
  | InVmSignInSucceeded
  | {
      ok: false;
      code:
        | "invalid_code"
        | "signing_in"
        | "exchange_failed"
        | "expired_state"
        | "already_added";
      error: string;
      reSignAccountUuid?: string;
    };

/** #5354 (Task 9): a re-sign start this server refuses; the route answers its own status. */
export class InVmReSignRefusal extends Error {
  constructor(
    readonly code: "not_found" | "busy",
    message: string
  ) {
    super(message);
    this.name = "InVmReSignRefusal";
  }
}

export type LoginStartResult = { loginToken: string; authorizeUrl: string };

export type LoginCompleteFailureCode =
  | "expired_state"
  | "csrf"
  | "exchange_failed"
  | "profile_failed"
  | "invalid_request"
  | "invalid_code"
  // #4349: a tenant VM — Hapimatic does not run the OAuth exchange there.
  | typeof IN_VM_SIGN_IN_REQUIRED;

export type LoginCompleteResult =
  | { ok: true; account: RedactedAccount }
  | { ok: false; code: LoginCompleteFailureCode; error: string };

export class AccountLoginService {
  private readonly pending = new Map<string, PendingLogin>();
  /** #4349: in-VM sign-ins waiting for the binary's identity (never a token). */
  private readonly pendingInVm = new Map<string, PendingInVmLogin>();
  /** #6211: finished sign-ins, so a poll racing the submit reads the same answer. */
  private readonly finishedInVm = new Map<
    string,
    { result: InVmLoginCompleteResult; owner: string; at: number }
  >();
  private readonly startNativeSignIn: StartClaudeNativeSignIn;
  private readonly findClaude: () => string | null;
  private readonly env: NodeJS.ProcessEnv;
  private readonly tenantVm: () => boolean;
  private readonly accountConfigsDir: string;
  private readonly fetchImpl?: FetchLike;
  private readonly now: () => number;
  private readonly isolatedSyncOptions: IsolatedCredentialsSyncOptions;
  private readonly syncIsolated: (
    accountUuid: string,
    token: FreshOauthToken,
    opts: IsolatedCredentialsSyncOptions
  ) => string[];
  private readonly writeMarker: (
    accountUuid: string,
    refreshToken: string,
    opts: IsolatedCredentialsSyncOptions,
    now: () => number
  ) => string[];
  private readonly readFolderDeadline: (
    accountUuid: string,
    opts: IsolatedCredentialsSyncOptions
  ) => number | null;
  private readonly readFolderSignInAt: (
    accountUuid: string,
    opts: IsolatedCredentialsSyncOptions
  ) => number | null;

  constructor(
    private readonly accountService: AccountService,
    opts: {
      fetchImpl?: FetchLike;
      now?: () => number;
      /**
       * Isolated-dir locations for the post-login write-through. Pass at least
       * `dataDir` in production so the per-instance kill-switch layout is
       * covered as well as the machine-global one.
       */
      isolatedSyncOptions?: IsolatedCredentialsSyncOptions;
      /** Injectable seam for tests; defaults to the real filesystem write. */
      syncIsolated?: (
        accountUuid: string,
        token: FreshOauthToken,
        opts: IsolatedCredentialsSyncOptions
      ) => string[];
      /** #6800 round 2 (R2-1): the sign-in marker writer (test seam). */
      writeSignInMarker?: (
        accountUuid: string,
        refreshToken: string,
        opts: IsolatedCredentialsSyncOptions,
        now: () => number
      ) => string[];
      /**
       * #6161 (Task 3): the account folder's deadline and sign-in marker time,
       * read to predict the replaced login's deadline (test seams; default to
       * `readFolderDeadline` / `readFolderSignInAt`).
       */
      readFolderDeadline?: (
        accountUuid: string,
        opts: IsolatedCredentialsSyncOptions
      ) => number | null;
      readFolderSignInAt?: (
        accountUuid: string,
        opts: IsolatedCredentialsSyncOptions
      ) => number | null;
      /** #4349: the tenant predicate (test seam; defaults to `isTenantVm`). */
      tenantVm?: () => boolean;
      /**
       * #4349: the account-configs base the in-VM sign-in creates its dir under (test seam).
       * Defaults to {@link resolveInVmAccountConfigsDir} over `isolatedSyncOptions.dataDir` — the
       * base the cli spawn path resolves `CLAUDE_CONFIG_DIR=<base>/<uuid>` from.
       */
      accountConfigsDir?: string;
      /** #6211: starts the sign-in child (test seam). */
      startNativeSignIn?: StartClaudeNativeSignIn;
      /** #6211: resolves the `claude` binary (test seam). */
      findClaude?: () => string | null;
      /** #6211: the env the kill switch is read from (test seam). */
      env?: NodeJS.ProcessEnv;
    } = {}
  ) {
    this.startNativeSignIn = opts.startNativeSignIn ?? startClaudeNativeSignIn;
    this.findClaude = opts.findClaude ?? findClaudePath;
    this.env = opts.env ?? process.env;
    this.tenantVm = opts.tenantVm ?? isTenantVm;
    this.accountConfigsDir =
      opts.accountConfigsDir ??
      resolveInVmAccountConfigsDir({
        dataDir: opts.isolatedSyncOptions?.dataDir,
      });
    this.fetchImpl = opts.fetchImpl;
    this.now = opts.now ?? Date.now;
    this.isolatedSyncOptions = opts.isolatedSyncOptions ?? {};
    this.syncIsolated = opts.syncIsolated ?? syncIsolatedCredentials;
    this.writeMarker = opts.writeSignInMarker ?? writeSignInMarker;
    this.readFolderDeadline = opts.readFolderDeadline ?? readFolderDeadline;
    this.readFolderSignInAt = opts.readFolderSignInAt ?? readFolderSignInAt;
  }

  /** Number of in-flight login attempts (test/diagnostic visibility). */
  pendingCount(): number {
    return this.pending.size;
  }

  /**
   * RR1: begin a PKCE login. Returns the Anthropic authorize URL plus an opaque
   * `loginToken` the client echoes back to `complete`. The `state`/`verifier`
   * stay server-side.
   */
  /** #4349: true on a TENANT VM, where only {@link startInVm} signs an account in. */
  inVmSignInRequired(): boolean {
    return this.tenantVm();
  }

  start(): LoginStartResult {
    // #4349 (R3, Task 4(a)): Hapimatic never runs its own provider OAuth flow on a tenant VM.
    if (this.tenantVm()) {
      throw new Error(
        `${IN_VM_SIGN_IN_REQUIRED}: on this VM, sign in with Claude Code's own /login (#4349)`
      );
    }
    this.sweepExpired();
    const { verifier, challenge, state } = generatePkce();
    const loginToken = randomUUID();
    this.pending.set(loginToken, {
      state,
      verifier,
      expiresAt: this.now() + LOGIN_TTL_MS,
    });
    return {
      loginToken,
      authorizeUrl: buildAuthorizeUrl({ challenge, state }),
    };
  }

  /**
   * RR2/RR3/RR4: complete the login. Validates the `loginToken` (single-use,
   * TTL) and `state` (CSRF), exchanges the code, resolves identity, persists a
   * new `StoredAccount`, and returns the redacted account.
   *
   * The Anthropic paste-back page presents the value as `<code>#<state>`; we
   * accept either a combined value (split on `#`) or the already-split `code`
   * with an optional explicit `state`.
   */
  async complete(args: {
    loginToken: string;
    code: string;
    state?: string;
  }): Promise<LoginCompleteResult> {
    // #4349 (R3): never exchange a code on a tenant VM (the code is not even read).
    if (this.tenantVm()) {
      return {
        ok: false,
        code: IN_VM_SIGN_IN_REQUIRED,
        error: "On this VM, sign in with Claude Code's own /login (#4349).",
      };
    }
    this.sweepExpired();

    const rawCode = (args.code ?? "").trim();
    if (!args.loginToken || !rawCode) {
      return {
        ok: false,
        code: "invalid_request",
        error: "loginToken and code are required.",
      };
    }

    // Accept the conventional `<code>#<state>` paste-back form: split off the
    // state fragment if present, preferring an explicit `args.state`.
    let code = rawCode;
    let pastedState = args.state?.trim() || undefined;
    const hashIdx = rawCode.indexOf("#");
    if (hashIdx >= 0) {
      code = rawCode.slice(0, hashIdx);
      if (!pastedState) {
        const frag = rawCode.slice(hashIdx + 1).trim();
        if (frag) pastedState = frag;
      }
    }
    if (!code) {
      return {
        ok: false,
        code: "invalid_request",
        error: "Authorization code is empty.",
      };
    }

    // #3452: refuse an obviously-wrong paste BEFORE consuming the single-use
    // loginToken, so the user can paste the real code without starting over.
    if (/^\d+$/.test(code)) {
      return {
        ok: false,
        code: "invalid_code",
        error: NOT_AN_AUTHORIZATION_CODE_MSG,
      };
    }

    const entry = this.pending.get(args.loginToken);
    if (!entry || this.now() > entry.expiresAt) {
      this.pending.delete(args.loginToken);
      return {
        ok: false,
        code: "expired_state",
        error: "Login session expired or unknown. Start over.",
      };
    }
    // Single-use: consume immediately so a replay cannot reuse the token.
    this.pending.delete(args.loginToken);

    // CSRF: if the page returned a state fragment, it MUST match ours.
    if (pastedState && pastedState !== entry.state) {
      return {
        ok: false,
        code: "csrf",
        error: "OAuth state mismatch — possible CSRF. Start over.",
      };
    }

    let tokens;
    try {
      tokens = await exchangeCodeForTokens(
        { code, verifier: entry.verifier, state: entry.state },
        { fetchImpl: this.fetchImpl, now: this.now }
      );
    } catch (err) {
      const detail =
        err instanceof OauthLoginError ? err.message : "Token exchange failed.";
      // #3452: Anthropic answered 400/401 — the code itself was rejected
      // (wrong value, already used, or expired). Say so in plain words; the
      // wire detail stays for diagnosis.
      const rejectedCode =
        err instanceof OauthLoginError && err.code === "invalid_code";
      return {
        ok: false,
        code: "exchange_failed",
        error: rejectedCode
          ? `Anthropic rejected that code (${detail}). Authorization codes work only once and expire within a few minutes. Start over to get a fresh sign-in link, approve access again, and paste the full code from the platform.claude.com page.`
          : detail,
      };
    }

    const profile = await fetchOauthProfile(tokens.accessToken, {
      fetchImpl: this.fetchImpl,
    });
    const accountUuid = profile?.accountUuid ?? tokens.accountUuid;
    const emailAddress = profile?.emailAddress ?? tokens.emailAddress;

    if (!accountUuid) {
      return {
        ok: false,
        code: "profile_failed",
        error: "Could not resolve the account identity (no accountUuid).",
      };
    }
    if (!tokens.refreshToken) {
      return {
        ok: false,
        code: "exchange_failed",
        error: "Token exchange returned no refresh token.",
      };
    }

    const nowMs = this.now();
    // Issue #6161 (R1, R2): this sign-in's deadline — the response's
    // `refresh_token_expires_in` or the 30-day default, as Claude Code records
    // it — and one log line naming the raw value as a non-secret tag (the
    // number, `absent`, or `non-number:<typeof>`). Never a token, never an email.
    const deadline = signInDeadline(nowMs, tokens.refreshTokenExpiresIn);
    console.log(
      `[accounts] sign-in ${accountUuid.slice(0, 8)}: refresh_token_expires_in=${tokens.refreshTokenExpiresInTag}`
    );
    // Issue #6801 (R13, Task 15): the sign-in rebuilds the record, so carry the
    // existing death history over, plus the death of the record it replaces when
    // that record died with a trusted time. The new record itself is unflagged
    // and carries no death time.
    // The read never fails the sign-in: the OAuth code is already spent, and an
    // unreadable old record only means there is no history to carry.
    let replaced: ReturnType<AccountService["getRaw"]> = null;
    try {
      replaced = this.accountService.getRaw(accountUuid);
    } catch (err) {
      console.warn(
        `[accounts] sign-in for ${accountUuid}: could not read the existing record (${err instanceof Error ? err.message : String(err)}); its death history is not carried`
      );
    }
    // Issue #6161 (R18): the replaced login's predicted deadline, resolved
    // BEFORE the write-through and the new marker change the folder, so each
    // recorded death carries the prediction it can be checked against.
    // Issue #6998 (Task 6, R4): the folder facts, read ONCE, feed both the
    // prediction and the death's sign-in time (readReplacedFolderFacts).
    const folder = readReplacedFolderFacts(replaced, accountUuid, {
      deadline: uuid => this.readFolderDeadline(uuid, this.isolatedSyncOptions),
      signInAt: uuid => this.readFolderSignInAt(uuid, this.isolatedSyncOptions),
    });
    const signInDeaths = carrySignInDeaths(
      replaced,
      folder &&
        this.predictReplacedDeadline(replaced, accountUuid, nowMs, folder),
      { ...folder, nowMs }
    );
    const candidate = {
      schema_version: 1 as const,
      accountUuid,
      emailAddress: emailAddress ?? "",
      organizationUuid: profile?.organizationUuid ?? "",
      organizationName: profile?.organizationName ?? "",
      displayName: profile?.displayName ?? "",
      billingType: "",
      // subscriptionType/rateLimitTier are display-only (plan badge) and are NOT
      // part of the token/profile contract Hapimatic captures — they populate on
      // the next token refresh. Default "" (matches AccountStore migration).
      subscriptionType: "",
      rateLimitTier: "",
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      expiresAt: tokens.expiresAt,
      scopes: tokens.scopes,
      capturedAt: nowMs,
      lastUsedAt: 0,
      lastRefreshedAt: 0,
      unrefreshable: false,
      ...(signInDeaths ? { signInDeaths } : {}),
      refreshTokenExpiresAt: deadline.at,
      refreshTokenExpiresAtSource: deadline.source,
    };

    const parsed = StoredAccountSchema.safeParse(candidate);
    if (!parsed.success) {
      return {
        ok: false,
        code: "exchange_failed",
        error: `Built account failed validation: ${parsed.error.message}`,
      };
    }

    this.accountService.add(parsed.data);
    // Write the fresh token THROUGH to any existing isolated credentials file.
    // Every token reader resolves the isolated dir before the store, so without
    // this a successful re-login stays invisible to `UsageService` and to the
    // cli spawn path — they keep serving the dead token and the account still
    // reads "Re-login required". Update-only, never create: see the invariant
    // note in `isolatedCredentialsSync.ts` (creating a dir would remove the
    // account from proactive refresh coverage, #3541). Best-effort by
    // contract — it never throws, so it cannot fail an otherwise-good login.
    try {
      this.syncIsolated(
        accountUuid,
        {
          accessToken: tokens.accessToken,
          refreshToken: tokens.refreshToken,
          expiresAt: tokens.expiresAt,
          scopes: tokens.scopes,
          refreshTokenExpiresAt: deadline.at,
        },
        this.isolatedSyncOptions
      );
    } catch {
      // The store write already succeeded and is authoritative for a
      // non-isolated account, so a secondary-cache failure must never turn a
      // working login into a reported failure. `syncIsolatedCredentials` does
      // not throw by construction; this guard makes that guarantee independent
      // of the injected seam rather than dependent on the callee's discipline.
    }
    // Issue #6800 (round 2, R2-1): leave the sign-in marker in the account's
    // existing folder, naming this token's fingerprint, so another instance on
    // this machine may lift a `host-chain-shared` flag for this token and no
    // other. Best-effort, like the write-through above.
    try {
      this.writeMarker(
        accountUuid,
        tokens.refreshToken,
        this.isolatedSyncOptions,
        this.now
      );
    } catch {
      // A missing marker only keeps the flag on the other instances.
    }
    return { ok: true, account: toRedactedAccount(parsed.data) };
  }

  /**
   * Issue #6161 (Task 3, R18): the deadline the shared rule gives the record a
   * sign-in replaces, over its store facts and the folder's live deadline and
   * marker time; null when there is no Anthropic oauth record or the rule
   * cannot resolve one. Never throws. Issue #6998: over the folder facts the
   * caller read once (readReplacedFolderFacts), which the death also uses.
   */
  private predictReplacedDeadline(
    replaced: ReturnType<AccountService["getRaw"]>,
    accountUuid: string,
    nowMs: number,
    folder: ReplacedFolderFacts
  ): number | null {
    if (!replaced || replaced.authKind === "env-token") return null;
    try {
      return resolveSignInDeadline({
        capturedAt: replaced.capturedAt,
        lastRefreshedAt: replaced.lastRefreshedAt ?? 0,
        expiresAt: replaced.expiresAt ?? 0,
        signInDeadline: replaced.refreshTokenExpiresAt ?? null,
        ...folder,
        // Issue #6895 (R7): a replaced adopted login's capturedAt is its
        // adoption time, so its death gets no boot-based prediction.
        capturedAtSource: replaced.capturedAtSource ?? null,
        nowMs,
      }).at;
    } catch (err) {
      // Review F8: said, never silent, because the prediction is R18's evidence.
      console.log(
        `[accounts] sign-in ${accountUuid.slice(0, 8)}: replaced deadline not predicted: ${err instanceof Error ? err.message : String(err)}`
      );
      return null;
    }
  }

  /**
   * #4349 (Task 5): begin an in-VM sign-in. Creates a NEW, EMPTY per-account config dir
   * (`<accountConfigsDir>/<uuid>/`, mode 0700) and returns the exact command to run in a terminal
   * on this VM — the unmodified `claude` with only that `CLAUDE_CONFIG_DIR` (an inherited
   * `CLAUDE_CODE_OAUTH_TOKEN` unset, so it cannot shadow the new sign-in). The user types `/login`;
   * the binary performs its own login and writes its own credential into the dir. The terminal is
   * the VM's own, so no authorization code passes through SPD's gateway. Only on a tenant VM.
   *
   * The user has to leave the dialog to reach a terminal, so an unexpired sign-in `owner` already
   * started is resumed (same token, dir and command, expiry renewed) rather than replaced: a
   * reopened dialog then polls the dir `/login` wrote into. Only {@link cancelInVm} ends one early.
   *
   * #6211: it also starts the unmodified `claude auth login --claudeai` in that dir and adds its
   * sign-in page, so the user can sign in without a terminal. The terminal command stays in the
   * answer, because both routes sign in to the same dir and either one registers it. A resume keeps
   * the child and its link; only a child that has ended is replaced.
   *
   * #5354 (R1): with `opts.accountUuid` it signs that EXISTING native account in again, in its own
   * folder ({@link startReSign}). An add never resumes a re-sign, and a re-sign never resumes an add.
   */
  async startInVm(
    owner = "",
    opts: { accountUuid?: string } = {}
  ): Promise<InVmLoginStartResult> {
    if (!this.tenantVm()) {
      throw new Error("in-VM sign-in runs only on a tenant VM (#4349)");
    }
    this.sweepExpired();
    if (opts.accountUuid !== undefined) {
      return this.startReSign(owner, opts.accountUuid);
    }
    let resumable: [string, PendingInVmLogin] | undefined;
    for (const pending of this.pendingInVm) {
      // The latest one started wins; a re-sign is not an add.
      if (pending[1].owner === owner && !pending[1].reSign) resumable = pending;
    }
    if (resumable) {
      const [loginToken, entry] = resumable;
      entry.expiresAt = this.now() + IN_VM_LOGIN_TTL_MS;
      await this.ensureSignInChild(loginToken, entry);
      return inVmStartResult(loginToken, entry);
    }
    const accountUuid = randomUUID();
    const configDir = join(this.accountConfigsDir, accountUuid);
    mkdirSync(this.accountConfigsDir, { recursive: true, mode: 0o700 });
    // Not recursive: a fresh uuid must never name an existing dir.
    mkdirSync(configDir, { mode: 0o700 });
    const loginToken = randomUUID();
    const entry: PendingInVmLogin = {
      accountUuid,
      configDir,
      owner,
      expiresAt: this.now() + IN_VM_LOGIN_TTL_MS,
    };
    this.pendingInVm.set(loginToken, entry);
    await this.ensureSignInChild(loginToken, entry);
    return inVmStartResult(loginToken, entry);
  }

  /**
   * #5354 (R1, R12): sign an existing native account in again in its own folder; a missing one is
   * made again 0700 as an add makes it (#7178), and nothing is renamed or removed. Keyed on the
   * account: the same owner joins, another is told busy.
   */
  private async startReSign(
    owner: string,
    accountUuid: string
  ): Promise<InVmLoginStartResult> {
    for (const [loginToken, entry] of this.pendingInVm) {
      if (!entry.reSign || entry.accountUuid !== accountUuid) continue;
      if (entry.owner !== owner) {
        throw new InVmReSignRefusal(
          "busy",
          "This account is already being signed in again from another window."
        );
      }
      entry.expiresAt = this.now() + IN_VM_LOGIN_TTL_MS;
      await this.ensureSignInChild(loginToken, entry);
      return inVmStartResult(loginToken, entry);
    }
    const record = this.nativeRecord(accountUuid, true);
    if (!record) {
      throw new InVmReSignRefusal(
        "not_found",
        "That account is not a Claude account signed in on this VM."
      );
    }
    let state = readNativeSignInState(record, this.accountConfigsDir);
    // A read caught mid-write is retried; one still unreadable counts as ended.
    for (let i = 0; i < 3 && !state.readable; i++) {
      await new Promise(done => setTimeout(done, 100));
      state = readNativeSignInState(record, this.accountConfigsDir);
    }
    // A re-sign that registered during the retries is joined or refused busy on a restart (F1).
    const raced = [...this.pendingInVm.values()].some(
      e => e.reSign && e.accountUuid === accountUuid
    );
    if (raced) return this.startReSign(owner, accountUuid);
    const loginToken = randomUUID();
    const entry: PendingInVmLogin = {
      accountUuid: record.accountUuid,
      configDir: record.configDir,
      owner,
      expiresAt: this.now() + IN_VM_LOGIN_TTL_MS,
      reSign: {
        identityAccountUuid: record.identityAccountUuid,
        emailAddress: record.emailAddress,
        baseline: reSignBaseline(state, this.now()),
      },
    };
    this.pendingInVm.set(loginToken, entry);
    await this.ensureSignInChild(loginToken, entry);
    return inVmStartResult(loginToken, entry);
  }

  /** #5354: {@link canonicalNativeRecord}; a re-sign's `remake` makes a missing folder (#7178). */
  private nativeRecord(
    accountUuid: string,
    remake = false
  ): NativeAnthropicStoredAccount | null {
    return canonicalNativeRecord(
      this.accountService,
      accountUuid,
      this.accountConfigsDir,
      remake
    );
  }

  private nativeRecords(): NativeAnthropicStoredAccount[] {
    return storedNativeRecords(this.accountService);
  }

  /** #5354 (R15): see {@link recordNeedsRenewing}. */
  private needsRenewing(record: NativeAnthropicStoredAccount): boolean {
    const base = this.accountConfigsDir;
    return recordNeedsRenewing(
      record,
      base,
      this.now(),
      SIGN_IN_WARNING_LEAD_MS
    );
  }

  /** #5354 (Task 8 step 4): a re-sign's landing, from its folder ({@link assessReSignLanding}). */
  private reSignLanding(entry: PendingInVmLogin): ReSignLanding {
    const base = this.accountConfigsDir;
    return folderLanding(entry, entry.reSign?.baseline, base, this.now());
  }

  /**
   * #5354 (Task 8 step 4, D3, R12): finish a landed re-sign: the record keeps its uuid and takes the
   * folder's identity; never registers, never removes the folder, never throws. `stuck`: landed but
   * not finished, `store` (entry kept for a retry) or `identity`; each logs one line, uuid8 only.
   */
  private finishReSign(
    loginToken: string,
    entry: PendingInVmLogin
  ): { result: InVmLoginCompleteResult; stuck?: "store" | "identity" } {
    const warn = (why: string) =>
      console.warn(
        `[accounts] re-sign ${entry.accountUuid.slice(0, 8)}: ${why}`
      );
    if (!this.reSignLanding(entry).landed) {
      const failed = entry.signIn?.failedExchange;
      return {
        result: failed
          ? {
              ok: false,
              code: "exchange_failed",
              error: inVmExchangeFailureMessage(failed),
            }
          : { ok: false, code: "not_signed_in", error: RE_SIGN_PENDING_MSG },
      };
    }
    const stuck = (why: "store" | "identity", error: string) => ({
      result: { ok: false, code: "not_signed_in", error, stuck: why } as const,
      stuck: why,
    });
    const identity = readDirIdentity(entry.configDir);
    if (!identity) {
      if (entry.reSign && !entry.reSign.identityWarned) {
        entry.reSign.identityWarned = true;
        warn("landed, but the folder's identity is unreadable");
      }
      return stuck("identity", RE_SIGN_IDENTITY_MSG);
    }
    let current: NativeAnthropicStoredAccount | null;
    try {
      current = this.nativeRecord(entry.accountUuid);
    } catch (err) {
      warn(
        `${err instanceof Error ? err.message : "store read failed"}; kept for a later check`
      );
      return stuck("store", RE_SIGN_SAVE_MSG);
    }
    if (!current) {
      warn(
        "its account was removed while it signed in again; the folder is kept"
      );
      return {
        result: this.settleReSign(loginToken, entry, {
          ok: false,
          code: "expired_state",
          // #5354 (M-SIGNIN): no Start over button remains in the dialog.
          error:
            "This account is no longer on this VM. Add it again with Sign in to Claude Code.",
        }),
      };
    }
    // From the existing raw record, so `lastUsedAt` and passthrough keys stay.
    const parsed = NativeAnthropicStoredAccountSchema.safeParse({
      ...current,
      identityAccountUuid: identity.accountUuid,
      emailAddress: identity.emailAddress,
      organizationUuid: identity.organizationUuid,
      organizationName: identity.organizationName,
      displayName: identity.displayName,
      billingType: identity.billingType,
      capturedAt: this.now(),
    });
    if (!parsed.success) return stuck("identity", RE_SIGN_IDENTITY_MSG);
    try {
      this.accountService.add(parsed.data);
    } catch (err) {
      warn(
        `the account store could not be written (${errorKind(err)}); kept for a later check`
      );
      return stuck("store", RE_SIGN_SAVE_MSG);
    }
    const identityChanged = describeIdentityChange(current, identity, () =>
      this.nativeRecords()
    );
    return {
      result: this.settleReSign(loginToken, entry, {
        ok: true,
        account: toRedactedAccount(parsed.data),
        ...(identityChanged ? { identityChanged } : {}),
      }),
    };
  }

  /** #5354: end a re-sign with this answer: off the pending list, its child stopped, its folder kept. */
  private settleReSign(
    loginToken: string,
    entry: PendingInVmLogin,
    result: InVmLoginCompleteResult
  ): InVmLoginCompleteResult {
    this.pendingInVm.delete(loginToken);
    void this.retireInVm(entry, "keep");
    this.finishedInVm.set(loginToken, {
      result,
      owner: entry.owner,
      at: this.now(),
    });
    return result;
  }

  /**
   * #6211: pass a pasted code to this sign-in's child. Only the unmodified binary exchanges it:
   * the code is written to the child's stdin and goes nowhere else. Registration stays with
   * {@link completeInVm}, which reads only the identity the binary wrote.
   */
  async submitInVmCode(
    loginToken: string,
    code: string,
    owner = ""
  ): Promise<InVmCodeSubmitResult> {
    this.sweepExpired();
    const entry = this.pendingInVm.get(loginToken);
    if (!entry || entry.owner !== owner) {
      return {
        ok: false,
        code: "expired_state",
        error: "This sign-in expired or is unknown. Try again.",
      };
    }
    if (entry.signInStarting) await entry.signInStarting;
    const signIn = entry.signIn;
    // A child that ended first never saw this code, so "not accepted" would be untrue.
    if (!signIn || signIn.endedUnsubmitted) {
      return {
        ok: false,
        code: "expired_state",
        error: "This sign-in has no link running. Open a new sign-in link.",
      };
    }
    const check = validatePastedCode(code, signIn.state);
    if (!check.ok) {
      return { ok: false, code: "invalid_code", error: check.error };
    }
    const outcome = await signIn.submit(check.code);
    if (outcome === "signing_in") {
      return { ok: false, code: "signing_in", error: "Still signing in." };
    }
    // #6275 S12: a poll that registered the account, or a cancel, settled this sign-in while the
    // code was exchanged. Stopping the child is then not a refusal, so answer what that settled.
    if (this.pendingInVm.get(loginToken) !== entry) {
      const finished = this.finishedInVm.get(loginToken);
      if (finished?.owner === owner) {
        const settled = finished.result;
        if (settled.ok) return settled;
        if (settled.code === "already_added") {
          return {
            ok: false,
            code: "already_added",
            error: settled.error,
            ...reSignOffer(settled.reSignAccountUuid),
          };
        }
      }
      return {
        ok: false,
        code: "expired_state",
        error: "This sign-in was stopped. Open a new sign-in link.",
      };
    }
    // #5354 (P10): a re-sign whose folder landed is finished, whatever the child's exit.
    if (
      entry.reSign &&
      (outcome === "signed_in" || this.reSignLanding(entry).landed)
    ) {
      return this.submitReSign(loginToken, entry);
    }
    if (outcome === "exchange_failed") {
      const failed = signIn.failedExchange;
      return {
        ok: false,
        code: "exchange_failed",
        error: failed
          ? inVmExchangeFailureMessage(failed)
          : IN_VM_EXCHANGE_UNREAD_MSG,
      };
    }
    const done = this.completeInVm(loginToken, owner);
    if (done.ok) return done;
    if (done.code === "already_added" || done.code === "expired_state") {
      return {
        ok: false,
        code: done.code,
        error: done.error,
        ...reSignOffer(done.reSignAccountUuid),
      };
    }
    // Exit 0 with no usable identity: nothing to register, and the flow is spent.
    // #6275 S20: the not-signed-in text a poll gets here does not fit the paste dialog.
    if (done.code === "not_signed_in") {
      console.warn(
        "[accounts] paste sign-in exited 0 but left no usable account to add"
      );
      return {
        ok: false,
        code: "exchange_failed",
        error: IN_VM_NO_ACCOUNT_AFTER_SIGN_IN_MSG,
      };
    }
    return { ok: false, code: "exchange_failed", error: done.error };
  }

  /** #5354 (P10): a re-sign's answer to a submitted code, from its folder alone. */
  private submitReSign(
    loginToken: string,
    entry: PendingInVmLogin
  ): InVmCodeSubmitResult {
    const { result, stuck } = this.finishReSign(loginToken, entry);
    if (result.ok) return result;
    if (result.code === "expired_state" || result.code === "exchange_failed") {
      return { ok: false, code: result.code, error: result.error };
    }
    if (stuck) return { ok: false, code: "signing_in", error: result.error };
    const l = this.reSignLanding(entry);
    console.warn(
      `[accounts] re-sign ${entry.accountUuid.slice(0, 8)}: exit 0, folder not landed (readable=${l.readable}, ended=${l.ended}, deadlineMoved=${l.deadlineMoved})`
    );
    return {
      ok: false,
      code: "exchange_failed",
      error: RE_SIGN_NOT_LANDED_MSG,
    };
  }

  /**
   * #6211: make sure a live child backs this sign-in. A failure leaves `signIn` unset, which reads
   * as "no link": the client shows an error with Try again (never an error of its own here).
   */
  private ensureSignInChild(
    loginToken: string,
    entry: PendingInVmLogin
  ): Promise<void> {
    if (entry.signInStarting) return entry.signInStarting;
    if (entry.signIn?.alive) return Promise.resolve();
    // A finished child's dir is about to register; a new child there could only get in the way.
    // #5354: an existing folder always holds an identity, so a re-sign asks whether it landed.
    const finished = entry.reSign
      ? this.reSignLanding(entry).landed
      : readDirIdentity(entry.configDir) !== null;
    if (entry.signIn && finished) return Promise.resolve();
    entry.signIn = undefined;
    if (!pasteSignInEnabled(this.env)) return Promise.resolve();
    let live = 0;
    for (const other of this.pendingInVm.values()) {
      if (other.signIn?.alive || other.signInStarting) live += 1;
    }
    if (live >= IN_VM_MAX_LIVE_SIGN_INS) {
      console.warn("[accounts] paste sign-in unavailable: too_many_live");
      return Promise.resolve();
    }
    const claudePath = this.findClaude();
    if (!claudePath) {
      console.warn("[accounts] paste sign-in unavailable: binary_missing");
      return Promise.resolve();
    }
    entry.signInStarting = this.startNativeSignIn({
      claudePath,
      configDir: entry.configDir,
      // #5354 (P4): pre-fill the account being signed in again.
      ...(entry.reSign ? { email: entry.reSign.emailAddress } : {}),
    })
      .then(res => {
        if (!res.ok) {
          console.warn(`[accounts] paste sign-in unavailable: ${res.reason}`);
          return;
        }
        entry.signIn = res.signIn;
        // Cancelled or registered while it was starting: it must not outlive the sign-in.
        if (this.pendingInVm.get(loginToken) !== entry) res.signIn.kill();
      })
      .catch(() => {
        console.warn("[accounts] paste sign-in unavailable: start_threw");
      })
      .finally(() => {
        entry.signInStarting = undefined;
      });
    return entry.signInStarting;
  }

  /**
   * #6211: end a sign-in's child, then deal with its dir. The removal waits for the child, because
   * a child still exiting could write into the dir again. With no child this runs synchronously.
   */
  private async retireInVm(
    entry: PendingInVmLogin,
    dir: "keep" | "remove",
    reason = "cancelled"
  ): Promise<void> {
    if (entry.signInStarting) await entry.signInStarting;
    if (entry.signIn?.alive) {
      entry.signIn.kill();
      await entry.signIn.exited;
    }
    // #5354 (R12): a re-sign's folder is the account's own, and is never removed.
    if (dir === "remove" && !entry.reSign) {
      this.removeInVmDir(entry.configDir, reason);
    }
  }

  /** #5354 (Task 8 step 5, R12): remove a sign-in's dir unless a stored account uses it ({@link removeSignInDir}). */
  private removeInVmDir(configDir: string, reason: string): boolean {
    return removeSignInDir(configDir, reason, () =>
      usedConfigDirs(this.accountService, this.accountConfigsDir)
    );
  }

  /**
   * #4349 (Task 5): register a started in-VM sign-in once the binary has written the account's
   * identity into its dir. The identity comes ONLY from `<dir>/.claude.json` `oauthAccount`
   * (email, uuids, names), and the stored record is a token-less `native` one whose key is the
   * dir's uuid. #5354: a re-sign reads three facts from `<dir>/.credentials.json` through
   * {@link readNativeSignInState} (the deadline, `loginEnded` and whether a refresh token is there)
   * and never a token. `not_signed_in` until the identity appears; the pending entry survives that
   * answer so the client can check again. This is the only registration, whichever route signed in.
   * A repeat call shortly after it answers the same, because the client's poll can race a code
   * submit.
   */
  completeInVm(loginToken: string, owner = ""): InVmLoginCompleteResult {
    this.sweepExpired();
    if (!loginToken) {
      return {
        ok: false,
        code: "invalid_request",
        error: "loginToken is required.",
      };
    }
    const entry = this.pendingInVm.get(loginToken);
    if (!entry || entry.owner !== owner) {
      const finished = this.finishedInVm.get(loginToken);
      if (finished?.owner === owner) return finished.result;
      return {
        ok: false,
        code: "expired_state",
        error: "This sign-in expired or is unknown. Try again.",
      };
    }
    // #5354: a re-sign never reaches registerInVm, whose duplicate branch removes a dir.
    if (entry.reSign) return this.finishReSign(loginToken, entry).result;
    const identity = readDirIdentity(entry.configDir);
    if (!identity) {
      const failed = entry.signIn?.failedExchange;
      if (failed) {
        return {
          ok: false,
          code: "exchange_failed",
          error: inVmExchangeFailureMessage(failed),
        };
      }
      // #5354 (M-SIGNIN): the in-app sign-in page is the only user path.
      return {
        ok: false,
        code: "not_signed_in",
        error: "No sign-in found yet. Finish signing in on the sign-in page.",
      };
    }
    return this.registerInVm(loginToken, entry, identity);
  }

  /** The registration itself, once the binary has written an identity into the sign-in's dir. */
  private registerInVm(
    loginToken: string,
    entry: PendingInVmLogin,
    identity: NonNullable<ReturnType<typeof readDirIdentity>>
  ): InVmLoginCompleteResult {
    const matches = this.nativeRecords().filter(
      a => a.identityAccountUuid === identity.accountUuid
    );
    // #5354 (Task 8 step 11): prefer the record whose sign-in needs renewing.
    const renewing = matches.find(a => this.needsRenewing(a));
    const duplicate = renewing ?? matches[0];
    if (duplicate) {
      this.pendingInVm.delete(loginToken);
      // #6211 R20: the new dir holds a live credential nothing references, so it goes rather than
      // lingering. #5354: removeInVmDir refuses any dir a stored account uses, so the existing
      // account's dir stays.
      const sameDir = duplicate.configDir === entry.configDir;
      void this.retireInVm(entry, sameDir ? "keep" : "remove", "duplicate");
      // #5354 (R15): name the account to renew, so the dialog offers "Sign in again" for it.
      const result: InVmLoginCompleteResult = renewing
        ? {
            ok: false,
            code: "already_added",
            error: `${identity.emailAddress} is already connected, and its sign-in needs renewing. Sign in again below.`,
            reSignAccountUuid: renewing.accountUuid,
          }
        : {
            ok: false,
            code: "already_added",
            error: `${identity.emailAddress} is already connected.`,
          };
      this.finishedInVm.set(loginToken, {
        result,
        owner: entry.owner,
        at: this.now(),
      });
      return result;
    }
    const now = this.now();
    const parsed = NativeAnthropicStoredAccountSchema.safeParse({
      schema_version: 1,
      authKind: "native",
      accountUuid: entry.accountUuid,
      identityAccountUuid: identity.accountUuid,
      emailAddress: identity.emailAddress,
      organizationUuid: identity.organizationUuid,
      organizationName: identity.organizationName,
      displayName: identity.displayName,
      billingType: identity.billingType,
      configDir: entry.configDir,
      capturedAt: now,
      lastUsedAt: 0,
    });
    if (!parsed.success) {
      return {
        ok: false,
        code: "not_signed_in",
        error: `The sign-in identity is incomplete: ${parsed.error.message}`,
      };
    }
    this.accountService.add(parsed.data);
    this.pendingInVm.delete(loginToken);
    void this.retireInVm(entry, "keep");
    const result: InVmLoginCompleteResult = {
      ok: true,
      account: toRedactedAccount(parsed.data),
    };
    this.finishedInVm.set(loginToken, { result, owner: entry.owner, at: now });
    return result;
  }

  /**
   * #4349: abandon a started in-VM sign-in, resolving once that is done. #6211: it leaves no live
   * credential where nothing can see or revoke it. The child stops first, because it can finish
   * writing up to the moment it exits. A sign-in that did finish then registers, which puts it on
   * Provider Accounts, and the caller gets that answer back rather than null. Anything else goes
   * with its dir, including a credential with no identity to register it under: that dir was made
   * for this sign-in, so nothing else refers to it.
   */
  async cancelInVm(
    loginToken: string,
    owner = ""
  ): Promise<InVmLoginCompleteResult | null> {
    const entry = this.pendingInVm.get(loginToken);
    if (!entry || entry.owner !== owner) {
      // A poll may have registered it just before this cancel, and its answer lost on the way.
      const finished = this.finishedInVm.get(loginToken);
      return finished?.owner === owner ? finished.result : null;
    }
    this.pendingInVm.delete(loginToken);
    await this.retireInVm(entry, "keep");
    // #5354 (Task 8 step 9): a re-sign finishes if its folder landed and otherwise keeps it; it
    // never registers. A finish the store refuses leaves the entry for a poll or the sweep.
    if (entry.reSign) {
      if (!this.reSignLanding(entry).landed) return null;
      this.pendingInVm.set(loginToken, entry);
      const { result, stuck } = this.finishReSign(loginToken, entry);
      if (!result.ok && stuck !== "store") this.pendingInVm.delete(loginToken);
      return result.ok ? result : null;
    }
    const identity = readDirIdentity(entry.configDir);
    let result: InVmLoginCompleteResult | null = null;
    if (identity) {
      try {
        result = this.registerInVm(loginToken, entry, identity);
      } catch (err) {
        // The account store could not be written. The sign-in goes back on the list, so a second
        // cancel, a poll or the sweep can still register its credential.
        this.pendingInVm.set(loginToken, entry);
        throw err;
      }
    }
    if (result?.ok || result?.code === "already_added") return result;
    this.removeInVmDir(entry.configDir, "cancelled");
    return null;
  }

  private sweepExpired(): void {
    const t = this.now();
    for (const [k, v] of this.pending) {
      if (t > v.expiresAt) this.pending.delete(k);
    }
    for (const [k, v] of this.pendingInVm) {
      if (t <= v.expiresAt) continue;
      // #5354 (Task 8 step 6): an expired re-sign finishes if its folder landed; otherwise its
      // child stops and the entry goes, and the folder stays (it is the account's own).
      if (v.reSign) {
        const { result, stuck } = this.finishReSign(k, v);
        if (!result.ok && stuck !== "store" && this.pendingInVm.get(k) === v) {
          this.pendingInVm.delete(k);
          void this.retireInVm(v, "keep");
        }
        continue;
      }
      // #6211 R20: a terminal sign-in finished while no dialog was polling. It holds a live
      // credential, so it registers rather than sitting where nothing can see or revoke it.
      const identity = readDirIdentity(v.configDir);
      if (identity) {
        try {
          this.registerInVm(k, v, identity);
        } catch (err) {
          // #5354 (R14): the account store could not be written. The entry stays, with its dir
          // and credential, so a later check registers it; nothing reaches the removal below.
          console.warn(
            `[accounts] sign-in ${v.accountUuid.slice(0, 8)}: registration failed in the sweep (${errorKind(err)}); kept for a later check`
          );
          continue;
        }
      }
      if (this.pendingInVm.get(k) === v) {
        this.pendingInVm.delete(k);
        // Nothing can register it after this, so a credential left here would only be stranded.
        void this.retireInVm(v, "remove", "expired");
      }
    }
    for (const [k, v] of this.finishedInVm) {
      if (t > v.at + IN_VM_REPEAT_COMPLETE_WINDOW_MS) {
        this.finishedInVm.delete(k);
      }
    }
  }
}

function inVmStartResult(
  loginToken: string,
  entry: PendingInVmLogin
): InVmLoginStartResult {
  return {
    loginToken,
    accountUuid: entry.accountUuid,
    configDir: entry.configDir,
    command: inVmSignInCommand(entry.configDir),
    // #5354 review 11: a child that has ended takes no code, so its link is never handed out.
    ...(entry.signIn?.alive ? { authorizeUrl: entry.signIn.authorizeUrl } : {}),
    ...(entry.reSign
      ? {
          reSignAccountUuid: entry.accountUuid,
          emailAddress: entry.reSign.emailAddress,
        }
      : {}),
  };
}

/** #6275 S12: a network error code from the child, in words. */
const NETWORK_REASONS: Record<NetworkErrorCode, string> = {
  ENOTFOUND: "its address lookup failed",
  EAI_AGAIN: "its address lookup failed",
  ECONNREFUSED: "the connection was refused",
  ECONNRESET: "the connection was dropped",
  ECONNABORTED: "the connection was dropped",
  EPIPE: "the connection was dropped",
  hangup: "the connection was dropped",
  ETIMEDOUT: "the request timed out",
  timeout: "the request timed out",
  ENETUNREACH: "the network is unreachable",
  EHOSTUNREACH: "the network is unreachable",
  ENETDOWN: "the network is unreachable",
  EPROTO: "the secure connection failed",
  tls: "the secure connection could not be verified",
};

/** #6275 S20: claude exited 0 but left no usable account behind for the paste sign-in. */
export const IN_VM_NO_ACCOUNT_AFTER_SIGN_IN_MSG =
  "Claude finished signing in, but left no account here to add. Open a new sign-in link and try again.";
/** A failed exchange whose cause could not be read (not expected; the submit just ended it). */
const IN_VM_EXCHANGE_UNREAD_MSG =
  "The sign-in did not finish. Open a new sign-in link.";

/**
 * #6275 S12, S20: what a failed paste exchange tells the user, by its cause, so a failed sign-in
 * says whether the network, a refusal in front of Anthropic, Anthropic's server or the code was
 * the problem. The server's log line for the child (`[accounts] paste sign-in ended: …`) carries
 * the exit code and signal.
 */
export function inVmExchangeFailureMessage({
  failure,
  end,
}: FailedNativeSignIn): string {
  switch (failure.cause) {
    case "code_refused":
      return "Anthropic did not accept that code. Open a new sign-in link and paste the code it shows.";
    case "denied":
      return `Anthropic's sign-in service refused the request (HTTP ${failure.status}), which is usually not about the code: something between this VM and Anthropic, such as a firewall or proxy, may be blocking it. Check this VM's network, then open a new sign-in link.`;
    case "network":
      return `This VM could not reach Anthropic to finish signing in: ${NETWORK_REASONS[failure.errorCode]}. Check its internet connection, then open a new sign-in link.`;
    case "server":
      return failure.status >= 400
        ? `Anthropic's sign-in service answered with an error (HTTP ${failure.status}). Wait a minute, then open a new sign-in link.`
        : `Anthropic's sign-in service gave an answer this sign-in could not use (HTTP ${failure.status}). Wait a minute, then open a new sign-in link.`;
    case "stopped":
      return "The sign-in stopped before it finished. Open a new sign-in link.";
    case "unknown": {
      const how = end.signal
        ? `was ended by ${end.signal}`
        : `exited with code ${end.code ?? "unknown"}`;
      return `The sign-in did not finish: claude ${how}. Open a new sign-in link.`;
    }
  }
}

/**
 * #4349: the base the in-VM sign-in creates `<base>/<uuid>` under — the same base the cli spawn
 * path binds `CLAUDE_CONFIG_DIR` from (`resolveAccountConfigsDir` in `cli/src/configuration.ts`,
 * #1643). By default it is the machine-global `${XDG_CONFIG_HOME:-~/.config}/hapimatic/account-configs`.
 * Under the `HAPI_ACCOUNT_CONFIG_SHARED` ∈ {0,false,no,off} kill switch it is the per-instance
 * `<dataDir>/account-configs`. This reads the SERVER's env: the VM env file
 * `~/.config/hapimatic/env` feeds both the server and the daemon unit, so the switch set there
 * reaches both. Without a `dataDir` the per-instance layout cannot be named, so the shared base is
 * kept.
 */
export function resolveInVmAccountConfigsDir(opts: {
  dataDir?: string;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
}): string {
  const env = opts.env ?? process.env;
  const flag = (env.HAPI_ACCOUNT_CONFIG_SHARED ?? "").toLowerCase();
  const shared = !(
    flag === "0" ||
    flag === "false" ||
    flag === "no" ||
    flag === "off"
  );
  if (!shared && opts.dataDir) return join(opts.dataDir, "account-configs");
  const xdgConfigBase =
    env.XDG_CONFIG_HOME?.trim() || join(opts.homeDir ?? homedir(), ".config");
  return join(xdgConfigBase, "hapimatic", "account-configs");
}

/**
 * #4349: the in-VM sign-in command for a fresh config dir. The dir is `<base>/<uuid>`, so it is
 * single-quoted; a quote in the base path (never produced by the default) is refused rather than
 * escaped.
 */
export function inVmSignInCommand(configDir: string): string {
  if (configDir.includes("'")) {
    throw new Error("account config dir path must not contain a single quote");
  }
  return `env -u CLAUDE_CODE_OAUTH_TOKEN CLAUDE_CONFIG_DIR='${configDir}' claude`;
}

/** The identity fields #4349 registers from a config dir's `.claude.json` — never a credential. */
interface DirIdentity {
  accountUuid: string;
  emailAddress: string;
  organizationUuid: string;
  organizationName: string;
  displayName: string;
  billingType: string;
}

/**
 * Read `<dir>/.claude.json` `oauthAccount` (what Claude Code writes after `/login`), or null while
 * it is absent or incomplete. The identity never comes from `.credentials.json`; #5354's sign-in
 * end facts come from {@link readNativeSignInState}, which keeps three facts and no token.
 */
export function readDirIdentity(configDir: string): DirIdentity | null {
  const path = join(configDir, ".claude.json");
  if (!existsSync(path)) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf-8")) as {
      oauthAccount?: Record<string, unknown>;
    };
    const a = parsed.oauthAccount;
    const str = (v: unknown): string => (typeof v === "string" ? v : "");
    if (!a || !str(a.accountUuid) || !str(a.emailAddress)) return null;
    return {
      accountUuid: str(a.accountUuid),
      emailAddress: str(a.emailAddress),
      organizationUuid: str(a.organizationUuid),
      organizationName: str(a.organizationName),
      displayName: str(a.displayName),
      billingType: str(a.billingType),
    };
  } catch {
    return null;
  }
}
