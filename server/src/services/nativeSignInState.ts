// SPDX-License-Identifier: AGPL-3.0-only
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { basename, join, resolve } from "node:path";
import {
  isNativeAnthropicAccount,
  type AnyStoredAccount,
  type NativeAnthropicStoredAccount,
} from "@hapi/protocol";

/**
 * #5354 (R13): the three facts the server may know about a native (in-VM) sign-in, read from the
 * account folder's own `.credentials.json`, which Claude Code writes. Never a token: the reader
 * keeps the deadline as a number, the ended state as a boolean and whether the file could be read.
 *
 * - `readable`: false when the folder is not the record's canonical folder, or the file could not
 *   be read or parsed. Then the other two fields make no claim.
 * - `deadlineAt`: `claudeAiOauth.refreshTokenExpiresAt` when it is a finite number, else null.
 * - `ended`: Claude Code ended the sign-in: `loginEnded` is a non-empty string, or the refresh
 *   token is not a non-empty string (a dead refresh empties it, with or without `loginEnded`), or
 *   the file or the canonical folder itself is missing (the cli then refuses to spawn there).
 */
export type NativeSignInState = {
  readable: boolean;
  deadlineAt: number | null;
  ended: boolean;
};

const UNREADABLE: NativeSignInState = Object.freeze({
  readable: false,
  deadlineAt: null,
  ended: false,
});

/** Same shape as the account store's path guard (`accountService.ts`, issue #1447 R11). */
const UUID_REGEX =
  /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

function unreadable(): NativeSignInState {
  return { ...UNREADABLE };
}

/**
 * Task 1: the three facts from the file's text, built field by field into a NEW object, so no
 * value from the file other than the finite deadline can reach the answer. Never throws; a parse
 * error is discarded, because its message can quote the input.
 */
export function parseNativeSignInState(raw: string): NativeSignInState {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return unreadable();
  }
  if (typeof parsed !== "object" || parsed === null) return unreadable();
  const oauth = (parsed as { claudeAiOauth?: unknown }).claudeAiOauth;
  if (typeof oauth !== "object" || oauth === null || Array.isArray(oauth)) {
    return unreadable();
  }
  const fields = oauth as {
    refreshTokenExpiresAt?: unknown;
    loginEnded?: unknown;
    refreshToken?: unknown;
  };
  const deadline = fields.refreshTokenExpiresAt;
  const deadlineAt =
    typeof deadline === "number" && Number.isFinite(deadline) ? deadline : null;
  const loginEnded =
    typeof fields.loginEnded === "string" && fields.loginEnded.length > 0;
  const hasRefreshToken =
    typeof fields.refreshToken === "string" && fields.refreshToken.length > 0;
  return { readable: true, deadlineAt, ended: loginEnded || !hasRefreshToken };
}

/** Claude Code's own test, inverted: a readable sign-in that is ended or past its deadline. */
export function nativeSignInEnded(
  state: NativeSignInState,
  nowMs: number
): boolean {
  return (
    state.readable &&
    (state.ended || (state.deadlineAt !== null && nowMs >= state.deadlineAt))
  );
}

/**
 * #5354 (R15): a sign-in a re-sign should renew: unreadable, ended, or ending within `leadMs`.
 */
export function nativeSignInNeedsRenewing(
  state: NativeSignInState,
  nowMs: number,
  leadMs: number
): boolean {
  return (
    !state.readable ||
    nativeSignInEnded(state, nowMs) ||
    (state.deadlineAt !== null && state.deadlineAt - nowMs <= leadMs)
  );
}

/** #5354 (R1): a folder's sign-in state when a re-sign started. */
export type ReSignBaseline = { deadlineAt: number | null; ended: boolean };

export type ReSignLanding = {
  landed: boolean;
  readable: boolean;
  ended: boolean;
  deadlineMoved: boolean;
};

/**
 * The baseline a re-sign keeps from the folder's state at its start. A file that
 * still cannot be read after the start's retries counts as ended: Claude Code
 * cannot use a file it cannot parse either, so any live sign-in found later was
 * written after the start.
 */
export function reSignBaseline(
  state: NativeSignInState,
  nowMs: number
): ReSignBaseline {
  if (!state.readable) return { deadlineAt: null, ended: true };
  return {
    deadlineAt: state.deadlineAt,
    ended: nativeSignInEnded(state, nowMs),
  };
}

/**
 * #5354 (Task 8 step 4): whether a re-sign has landed, from the folder alone, never from the
 * sign-in child's exit code (Claude Code 2.1.321 can exit 0 without saving, P10). Landed: the
 * folder's sign-in is readable and live, and either it had ended at the start or its deadline
 * moved later (a refresh never moves it later; a sign-in writes a new one, P1).
 */
export function assessReSignLanding(
  state: NativeSignInState,
  baseline: ReSignBaseline,
  nowMs: number
): ReSignLanding {
  const ended = nativeSignInEnded(state, nowMs);
  const deadlineMoved =
    state.deadlineAt !== null &&
    (baseline.deadlineAt === null || state.deadlineAt > baseline.deadlineAt);
  return {
    landed: state.readable && !ended && (baseline.ended || deadlineMoved),
    readable: state.readable,
    ended,
    deadlineMoved,
  };
}

type NativeFolderRef = Pick<
  NativeAnthropicStoredAccount,
  "accountUuid" | "configDir"
>;

/**
 * True when the record's uuid has the canonical shape, its `configDir` is exactly
 * `<accountConfigsDir>/<uuid>`, and that folder exists. Never throws.
 */
export function isCanonicalNativeFolder(
  record: NativeFolderRef,
  accountConfigsDir: string
): boolean {
  if (!namesCanonicalFolder(record, accountConfigsDir)) return false;
  try {
    return (
      existsSync(record.configDir) && statSync(record.configDir).isDirectory()
    );
  } catch {
    return false;
  }
}

/**
 * #7178 (RF2-1): true when the record names its canonical folder and nothing at all is at that
 * path (lstat answers ENOENT), the case R-1 reads ended and offers Sign in again for, so a re-sign
 * may make the folder again. A file, a dangling link (which R-1 also reads ended, as stat follows
 * it) or a path lstat cannot read is not missing, so a re-sign answers not_found for it. Never
 * throws.
 */
export function isMissingCanonicalNativeFolder(
  record: NativeFolderRef,
  accountConfigsDir: string
): boolean {
  if (!namesCanonicalFolder(record, accountConfigsDir)) return false;
  try {
    lstatSync(record.configDir);
    return false;
  } catch (err) {
    return isMissing(err);
  }
}

/** The record's uuid has the canonical shape and its `configDir` is exactly `<base>/<uuid>`. */
function namesCanonicalFolder(
  record: NativeFolderRef,
  accountConfigsDir: string
): boolean {
  return (
    UUID_REGEX.test(record.accountUuid) &&
    record.configDir === join(accountConfigsDir, record.accountUuid)
  );
}

const ENDED: NativeSignInState = Object.freeze({
  readable: true,
  deadlineAt: null,
  ended: true,
});

function isMissing(err: unknown): boolean {
  return (err as { code?: unknown } | null)?.code === "ENOENT";
}

/** One read of a canonical folder; see {@link readNativeSignInState}. */
function readCanonicalFolder(dir: string): NativeSignInState {
  try {
    if (!statSync(dir).isDirectory()) return unreadable();
  } catch (err) {
    // #5354 R-1: a missing canonical folder is ended for D4's reason: the cli refuses it alike.
    return isMissing(err) ? { ...ENDED } : unreadable();
  }
  let raw: string;
  try {
    raw = readFileSync(join(dir, ".credentials.json"), "utf-8");
  } catch (err) {
    // A missing file in an existing canonical folder: the sign-in is gone (D4).
    return isMissing(err) ? { ...ENDED } : unreadable();
  }
  return parseNativeSignInState(raw);
}

/**
 * Task 2: read a native record's sign-in state from its own folder. Refuses (unreadable) unless
 * the record names its canonical folder, so a hand-edited record cannot point the reader anywhere
 * else. A missing canonical folder, or a missing file in it, reads ended (D4, #5354 R-1). Any other
 * failure gets one immediate re-read, which clears a passing error, before it reads unreadable.
 * The base is the caller's (the login service's own `accountConfigsDir`); this never resolves one
 * itself. Never throws, logs nothing, and returns no value from the file except the finite deadline.
 */
export function readNativeSignInState(
  record: NativeFolderRef,
  accountConfigsDir: string
): NativeSignInState {
  if (!namesCanonicalFolder(record, accountConfigsDir)) return unreadable();
  const first = readCanonicalFolder(record.configDir);
  return first.readable ? first : readCanonicalFolder(record.configDir);
}

/**
 * #5354: what a re-sign answers while its folder has not landed a new sign-in.
 * M-SIGNIN (Matt's requirement): a user-facing line never sends the user to a
 * terminal or a command; the in-app sign-in page is the only user path.
 */
export const RE_SIGN_PENDING_MSG =
  "No new sign-in found yet in this account's folder. Finish signing in on the sign-in page.";

/** #5354: a re-sign landed, but the account store could not be written; the next check retries. */
export const RE_SIGN_SAVE_MSG =
  "Signed in, but this VM could not save the account yet. Check again in a moment.";

/** #5354 (P10): the paste child exited 0, but the account's folder holds no new sign-in. */
export const RE_SIGN_NOT_LANDED_MSG =
  "The sign-in did not reach this account's folder. Open a new sign-in link and try again.";

/**
 * #5354 (R3, R17): the refusal for a native account whose sign-in has ended, shared by the
 * session switch and the hub's pre-spawn gate. M-SIGNIN: it names the in-app renewal only.
 */
export function nativeSignInEndedMessage(
  emailAddress: string | undefined
): string {
  const who = emailAddress
    ? `The sign-in for ${emailAddress}`
    : "This account's sign-in";
  return `${who} has ended. Choose Sign in again in Provider Accounts to renew it.`;
}

/**
 * #5354 R-1: what one folder read says a native sign-in is. `ended` is a fact (Claude Code's own
 * end, or a missing file or folder); `unreadable` makes no claim, so no surface calls it ended.
 */
export type NativeSignInVerdict = "live" | "ended" | "unreadable";

export function nativeSignInVerdict(
  state: NativeSignInState,
  nowMs: number
): NativeSignInVerdict {
  if (!state.readable) return "unreadable";
  return nativeSignInEnded(state, nowMs) ? "ended" : "live";
}

/**
 * #5354 R-1: the refusal for a native account whose sign-in could not be read, shared by the
 * session switch and the hub's pre-spawn gate. It claims no end; M-SIGNIN: the in-app renewal only.
 */
export function nativeSignInUnreadableMessage(
  emailAddress: string | undefined
): string {
  const whose = emailAddress
    ? `the sign-in for ${emailAddress}`
    : "this account's sign-in";
  return `Hapimatic could not read ${whose} on this VM just now. Try again in a moment; if it keeps failing, choose Sign in again in Provider Accounts.`;
}

/**
 * #5354 (R3, R17, R-1): why a native target is refused (its sign-in ended, or could not be read),
 * else null. Both gates refuse before anything is replaced or spawned.
 */
export function nativeSignInRefusal(
  emailAddress: string | undefined,
  verdict: NativeSignInVerdict
): { message: string; code: string } | null {
  if (verdict === "ended") {
    return {
      message: nativeSignInEndedMessage(emailAddress),
      code: "account_unrefreshable",
    };
  }
  if (verdict === "unreadable") {
    return {
      message: nativeSignInUnreadableMessage(emailAddress),
      code: "native_sign_in_unreadable",
    };
  }
  return null;
}

/** #5354 (R3): a native account bound off its tenant VM. */
export const NATIVE_OFF_TENANT_MESSAGE =
  "This account signs in inside its VM and can be used only there.";

/** #5354 (R3, R-1): why a native switch target is refused (off its tenant VM, ended, unreadable), else null. */
export function nativeSwitchRefusal(
  emailAddress: string,
  verdict: NativeSignInVerdict,
  tenant: boolean
): { message: string; code: string } | null {
  if (!tenant) {
    return {
      message: NATIVE_OFF_TENANT_MESSAGE,
      code: "native_account_off_tenant",
    };
  }
  return nativeSignInRefusal(emailAddress, verdict);
}

/** #5354 (R15): the `reSignAccountUuid` field of an answer, present only when there is one. */
export function reSignOffer(accountUuid: string | undefined): {
  reSignAccountUuid?: string;
} {
  return accountUuid ? { reSignAccountUuid: accountUuid } : {};
}

/** #5354 (D3): a re-sign landed as another identity; the record now names the folder's one. */
export type ReSignIdentityChange = {
  from: string;
  to: string;
  /** Another stored account already holds the new identity. */
  listedTwice: boolean;
};

/**
 * #5354 (D3): the identity change a landed re-sign reports, or undefined when the folder still
 * holds the record's identity. `others` lists the stored native records; when it throws, the
 * change is still reported, without the listed-twice fact.
 */
export function describeIdentityChange(
  current: {
    accountUuid: string;
    identityAccountUuid: string;
    emailAddress: string;
  },
  landed: { accountUuid: string; emailAddress: string },
  others: () => Array<{ accountUuid: string; identityAccountUuid: string }>
): ReSignIdentityChange | undefined {
  if (landed.accountUuid === current.identityAccountUuid) return undefined;
  let listedTwice = false;
  try {
    listedTwice = others().some(
      a =>
        a.accountUuid !== current.accountUuid &&
        a.identityAccountUuid === landed.accountUuid
    );
  } catch {
    // The store could not be listed again.
  }
  return { from: current.emailAddress, to: landed.emailAddress, listedTwice };
}

/**
 * #5354: a short, safe name for an error in a log line: its errno code when it has
 * one, else its class name. Never its message, which can quote a path or input.
 */
export function errorKind(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code;
  if (typeof code === "string" && /^[A-Z0-9_]{1,32}$/.test(code)) return code;
  return err instanceof Error ? err.name : typeof err;
}

/**
 * #5354 (Task 8 step 5, R12): remove an in-VM sign-in's dir, unless a stored
 * account uses it. `usedDirs` lists every dir a stored account uses (its uuid's
 * canonical dir and a native record's `configDir`); it is read now, and a throw
 * while reading it refuses the removal (fail closed). Paths compare resolved. One
 * `[accounts]` line per removal, refusal or failed removal, with the dir's uuid8
 * only.
 */
export function removeSignInDir(
  configDir: string,
  reason: string,
  usedDirs: () => Iterable<string>
): boolean {
  const target = resolve(configDir);
  const uuid8 = basename(target).slice(0, 8);
  try {
    for (const dir of usedDirs()) {
      if (resolve(dir) !== target) continue;
      console.warn(
        `[accounts] sign-in dir ${uuid8} kept: a stored account uses it`
      );
      return false;
    }
  } catch (err) {
    console.warn(
      `[accounts] sign-in dir ${uuid8} kept: the account store could not be read (${errorKind(err)})`
    );
    return false;
  }
  try {
    rmSync(target, { recursive: true, force: true });
  } catch (err) {
    console.warn(
      `[accounts] sign-in dir ${uuid8} not removed (${reason}): ${errorKind(err)}`
    );
    return false;
  }
  console.log(`[accounts] sign-in dir ${uuid8} removed (${reason})`);
  return true;
}

/**
 * #7178 (RF2-1): a re-sign's remake of a missing canonical folder, as an add makes one: the base
 * recursively at 0700, then the account's own folder, not recursively, at 0700. An own folder
 * that appeared meanwhile (EEXIST) is kept for the caller's re-check; any other failure throws
 * with the errno only, never a path, because the route's 500 body carries the message. A record
 * whose folder is not missing ({@link isMissingCanonicalNativeFolder}) is left as it is.
 */
export function remakeMissingCanonicalNativeFolder(
  record: NativeFolderRef,
  accountConfigsDir: string
): void {
  if (!isMissingCanonicalNativeFolder(record, accountConfigsDir)) return;
  try {
    mkdirSync(accountConfigsDir, { recursive: true, mode: 0o700 });
  } catch (err) {
    throw new Error(
      `the account's folder could not be made (${errorKind(err)})`
    );
  }
  try {
    // Not recursive: only the account's own folder is made.
    mkdirSync(record.configDir, { mode: 0o700 });
  } catch (err) {
    if ((err as { code?: unknown } | null)?.code !== "EEXIST") {
      throw new Error(
        `the account's folder could not be made (${errorKind(err)})`
      );
    }
  }
}

/**
 * #5354: the stored native record whose folder is its canonical, existing one, else null. A store
 * read error throws (errno only), so it is never mistaken for an absent account. #7178 (T7-7178):
 * with `remake` (a re-sign only), a missing canonical folder is first made again
 * ({@link remakeMissingCanonicalNativeFolder}), so the renewal runs in-app.
 */
export function canonicalNativeRecord(
  store: Pick<AccountStoreReader, "getRawAny">,
  accountUuid: string,
  accountConfigsDir: string,
  remake = false
): NativeAnthropicStoredAccount | null {
  let raw: AnyStoredAccount | null;
  try {
    raw = store.getRawAny(accountUuid);
  } catch (err) {
    throw new Error(`the account store could not be read (${errorKind(err)})`);
  }
  if (!raw || !isNativeAnthropicAccount(raw)) return null;
  if (remake) remakeMissingCanonicalNativeFolder(raw, accountConfigsDir);
  return isCanonicalNativeFolder(raw, accountConfigsDir) ? raw : null;
}

/** #5354: a re-sign landed, but the folder's `.claude.json` holds no readable identity yet. */
export const RE_SIGN_IDENTITY_MSG =
  "Signed in, but this account's folder holds no readable account identity yet. Check again in a moment.";

/** #5354: the part of the account store these helpers read. */
export type AccountStoreReader = {
  list(): Array<{ accountUuid: string }>;
  getRawAny(accountUuid: string): AnyStoredAccount | null;
};

/** Every stored native record (the store's list, read raw). Throws when the store does. */
export function storedNativeRecords(
  store: AccountStoreReader
): NativeAnthropicStoredAccount[] {
  const records: NativeAnthropicStoredAccount[] = [];
  for (const a of store.list()) {
    const raw = store.getRawAny(a.accountUuid);
    if (raw && isNativeAnthropicAccount(raw)) records.push(raw);
  }
  return records;
}

/** Every dir a stored account uses: its uuid's canonical dir and a native record's own. */
export function* usedConfigDirs(
  store: AccountStoreReader,
  accountConfigsDir: string
): Iterable<string> {
  for (const a of store.list()) {
    yield join(accountConfigsDir, a.accountUuid);
    const raw = store.getRawAny(a.accountUuid);
    if (raw && isNativeAnthropicAccount(raw)) yield raw.configDir;
  }
}

/**
 * #5354 (R15): a native record whose sign-in a re-sign should renew: its canonical folder's
 * sign-in has ended, is unreadable, or ends within `leadMs`, or (#7178 S2-7178) its canonical
 * folder is missing, which a re-sign makes again. False for a record whose folder is not its
 * canonical one, which a re-sign cannot use.
 */
export function recordNeedsRenewing(
  record: NativeAnthropicStoredAccount,
  accountConfigsDir: string,
  nowMs: number,
  leadMs: number
): boolean {
  if (isMissingCanonicalNativeFolder(record, accountConfigsDir)) return true;
  if (!isCanonicalNativeFolder(record, accountConfigsDir)) return false;
  const state = readNativeSignInState(record, accountConfigsDir);
  return nativeSignInNeedsRenewing(state, nowMs, leadMs);
}

/** #5354: a pending sign-in's landing; never landed without a re-sign baseline. */
export function folderLanding(
  ref: NativeFolderRef,
  baseline: ReSignBaseline | undefined,
  accountConfigsDir: string,
  nowMs: number
): ReSignLanding {
  const state = readNativeSignInState(ref, accountConfigsDir);
  const landing = assessReSignLanding(
    state,
    baseline ?? { deadlineAt: null, ended: false },
    nowMs
  );
  return baseline ? landing : { ...landing, landed: false };
}

/** The two facts a sign-in reads from the replaced login's folder (#6161, #6998). */
export type ReplacedFolderFacts = {
  folderDeadline: number | null;
  folderSignInAt: number | null;
};

/**
 * Issue #6998 (Task 6, R4; ruling ML-6998): the replaced login's folder facts,
 * read ONCE in #6161's order (the deadline, then the marker) and BEFORE the
 * sign-in's write-through and new marker change the folder, so its predicted
 * deadline and its death's sign-in time see the same values. The keys are the
 * deadline rule's and `carrySignInDeaths`'s own. Null when there is no record
 * to replace, an `env-token` one (no folder), or a read throws: the sign-in
 * then records no prediction and the death without folder facts, as before.
 * Never throws; a failed read is logged (review F8, #6161: never silent).
 */
export function readReplacedFolderFacts(
  replaced: { authKind?: string | null } | null,
  accountUuid: string,
  read: {
    deadline: (accountUuid: string) => number | null;
    signInAt: (accountUuid: string) => number | null;
  },
  log: (line: string) => void = line => console.log(line)
): ReplacedFolderFacts | null {
  if (!replaced || replaced.authKind === "env-token") return null;
  try {
    const folderDeadline = read.deadline(accountUuid);
    return { folderDeadline, folderSignInAt: read.signInAt(accountUuid) };
  } catch (err) {
    log(
      `[accounts] sign-in ${accountUuid.slice(0, 8)}: folder facts not read, replaced deadline not predicted: ${err instanceof Error ? err.message : String(err)}`
    );
    return null;
  }
}
