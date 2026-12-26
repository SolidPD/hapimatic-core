// SPDX-License-Identifier: AGPL-3.0-only
import {
  type CSSProperties,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { AlertTriangle, RotateCcw } from "lucide-react";
import type { ApiClient } from "@/api/client";
import { Button } from "@/components/ui/button";
import { HoverTooltipButton } from "@/components/ui/tooltip";
import {
  reSignOfferFrom,
  useAccountLogin,
  useInVmAccountLogin,
  type InVmSignedIn,
} from "@/hooks/mutations/useAccountActions";
import { errorReporter } from "@/lib/error-reporter";
import { computeSignInEnding } from "@hapi/protocol";
import {
  IN_VM_SIGN_IN_REQUIRED,
  type InVmLoginStartResponse,
  type InVmLoginCancelResponse,
  type ReSignIdentityChange,
} from "@/types/api";
import type { LoginNode } from "./NodeLoginList";
import {
  CopyButton,
  errCode,
  errMessage,
  INPUT_CLASS,
  isTransientCheckError,
} from "./loginStepShared";
import {
  clearPendingSignIn,
  IN_VM_PENDING_TTL_MS,
  OAUTH_PENDING_TTL_MS,
  readPendingSignIn,
  writePendingSignIn,
} from "./pendingSignIn";

/** Issue #4349: how often the in-VM panel asks whether `/login` has finished. */
export const IN_VM_CHECK_INTERVAL_MS = 4000;

/**
 * Local pre-check (#3452): a digits-only paste is the shape of the 6-digit
 * sign-in code claude.com emails during login — never an authorization code.
 * Catching it here keeps the single-use login session alive.
 */
export const NOT_AN_AUTHORIZATION_CODE_HINT =
  "That looks like the 6-digit sign-in code claude.com emailed you. That code " +
  "belongs on the claude.com sign-in page, not here. Finish signing in there, " +
  "click Authorize, then copy the long authorization code shown on the " +
  "platform.claude.com page and paste that here (the whole thing, including " +
  "the part after #).";

/**
 * #5354 (M-SIGNIN): an in-VM start answered with no sign-in page. The user gets
 * this and Try again, never terminal steps.
 */
export const IN_VM_SIGN_IN_PAGE_UNAVAILABLE =
  "The Claude sign-in page could not open on this VM.";

/** #5354 (D3): the line a re-sign that landed as another identity shows. */
function identityChangeLine(c: ReSignIdentityChange): string {
  const twice = c.listedTwice ? ` ${c.to} is now listed twice on this VM.` : "";
  return `This account now signs in as ${c.to} (was ${c.from}).${twice}`;
}

/**
 * #5354 (PRB-A): how many of the name's first characters a cut address keeps.
 * Measured at 393 px: 6 left two same-domain names that differ after their sixth
 * character reading the same; 12 kept both kinds of pair apart.
 */
const RESIGN_NAME_MIN_CHARS = 12;

/**
 * #5354 (O1): "Sign in again to <email>" whose address names its account on a
 * 393 px phone, where no hover tooltip shows the whole address. The local part
 * gives way first; the domain never shrinks, so two accounts that differ only by
 * domain never read the same. A shrinking domain, even at a far lower rate, took
 * a sub-pixel share of the overflow and showed an ellipsis (measured in a browser,
 * fix round FR1). The text stays the whole sentence.
 * PRB-A: below sm an address that does not fit beside "Sign in again to" takes its own line, and a cut keeps the name's first RESIGN_NAME_MIN_CHARS characters and the domain the rest, replacing FR1's "only a domain wider than the whole row is cut"; from sm up the label stays on one line.
 */
function SignInAgainLabel(props: { email: string }) {
  const at = props.email.lastIndexOf("@");
  const local = at > 0 ? props.email.slice(0, at) : props.email;
  const domain = at > 0 ? props.email.slice(at) : "";
  // The domain's maximum is the line less the name's first characters (in `ch`),
  // which is the name's floor: a long domain stops there and the name takes the
  // rest. The name has no min-width, because one pads a name narrower than its
  // floor and shows a gap before the @ (measured at 393 and 2560 px, PRB-A round 3).
  // #7139: both boxes grow to the room the line has, because that percentage of a
  // box shrunk to its own text cut "robin@example.com" with a third of the line free.
  const keep = Math.min(Array.from(local).length, RESIGN_NAME_MIN_CHARS);
  // #7139: `ch` is a digit's width, so the floor of a name with narrow letters
  // was wider than the name and cut a domain that had room. With that floor the
  // name is laid out at its own width, which is then the most the floor may be.
  const fitFloor = (name: HTMLSpanElement | null): void => {
    if (!name?.parentElement) return;
    const { style } = name.parentElement;
    style.setProperty("--resign-name-min", `${keep}ch`);
    const { width } = window.getComputedStyle(name);
    if (!width.endsWith("px")) return;
    style.setProperty("--resign-name-min", `min(${keep}ch, ${width})`);
  };
  return (
    <span className="flex min-w-0 grow flex-wrap overflow-hidden whitespace-nowrap sm:flex-nowrap">
      <span className="shrink-0 whitespace-pre">{"Sign in again to "}</span>
      <span
        className="flex min-w-0 max-w-full grow"
        data-testid="resign-email"
        style={{ "--resign-name-min": `${keep}ch` } as CSSProperties}
      >
        <span
          ref={fitFloor}
          className="min-w-0 shrink-[100] truncate"
          data-testid="resign-email-local"
        >
          {local}
        </span>
        {domain && (
          <span
            className="max-w-[calc(100%_-_var(--resign-name-min))] shrink-0 truncate"
            data-testid="resign-email-domain"
          >
            {domain}
          </span>
        )}
      </span>
    </span>
  );
}

/** #6054 SINK-1: Done's failure line for a code exchange whose node the user
 *  left while it ran. The node change discarded the link, so no line asks for
 *  the code again; each names the node the code was sent to. */
function leftNodeDoneError(err: unknown, nodeName: string): string {
  const c = errCode(err);
  const text =
    c === "invalid_code"
      ? "that code was not accepted · open a new link there"
      : c === "login_session_lost"
        ? "the sign-in expired or the node restarted · open a new link there"
        : c === "login_outcome_unknown" || c === undefined
          ? "no answer · check its accounts before retrying"
          : `${errMessage(err, "Login failed.")} · open a new link there`;
  return `${nodeName}: ${text}`;
}

// ---------------------------------------------------------------------------
// Anthropic login step (R4, R11)
// ---------------------------------------------------------------------------

export type AnthropicStep = ReturnType<typeof useAnthropicLoginStep>;

/**
 * #6161 R19: the start answer's older sibling daemons, as names. The field
 * crosses the federation from nodes of any build, so anything but an array of
 * strings reads as none.
 */
function olderSiblingNames(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((n): n is string => typeof n === "string" && n.length > 0)
    : [];
}

/**
 * The Anthropic sign-in on the selected node (B's node-targeted routes). The
 * login starts only when "Sign in to Claude Code" is tapped; changing the node
 * discards a started login (its PKCE state belongs to that node). On a tenant VM
 * (#4349) the UI host's start answers `in_vm_sign_in_required` and the step
 * switches to the in-VM sign-in: the same link and code paste, driven by the
 * unmodified binary on the VM (#6211). #5354 (M-SIGNIN, Matt's requirement): the
 * link is the only user path; when no link could start, the step shows a plain
 * error with Try again, never terminal steps (those stay in operator runbooks).
 */
export function useAnthropicLoginStep(
  api: ApiClient | null,
  opts: {
    node: LoginNode | null;
    isOpen: boolean;
    /** Fired once per account the step adds (the in-VM sign-in included). */
    onAdded: () => void;
    /** #5354 (R1, R9): a re-login link's account; the step offers its re-sign. */
    reSignAccountUuid?: string;
  }
) {
  const { node, isOpen, onAdded, reSignAccountUuid } = opts;
  const nodeId = node && !node.isUiHost ? node.nodeId : undefined;
  const { start, complete, isStarting, isCompleting } = useAccountLogin(
    api,
    nodeId ? { nodeId } : undefined
  );
  // useInVmAccountLogin returns new functions every render; read them through a
  // ref so the callbacks below (and the poll effect) stay stable.
  const inVmLogin = useInVmAccountLogin(api);
  const inVmLoginRef = useRef(inVmLogin);
  inVmLoginRef.current = inVmLogin;

  const [loginToken, setLoginToken] = useState<string | null>(null);
  // #7139 (W2): the token of a sign-in the main button began in this window.
  const [ownToken, setOwnToken] = useState<string | null>(null);
  const [authorizeUrl, setAuthorizeUrl] = useState<string | null>(null);
  // #6161 R19: the start answer's older sibling daemons on the node, kept beside
  // the link. `clearLink` clears it, so a node change and a new start do too.
  const [olderSiblings, setOlderSiblings] = useState<string[]>([]);
  const [code, setCode] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [hint, setHint] = useState<string | null>(null);
  const [inVm, setInVm] = useState<InVmLoginStartResponse | null>(null);
  // #6211: an in-VM start waits for the binary to print its link.
  const [inVmStarting, setInVmStarting] = useState(false);
  // #7139 (W2): that start picks a waiting sign-in up; the answer says whose it is.
  const [pickingUp, setPickingUp] = useState(false);
  const [inVmSubmitting, setInVmSubmitting] = useState(false);
  // #6211: the exchange outlasted the server's wait; the poll reports its end.
  const [signingIn, setSigningIn] = useState(false);
  // PR A close, SF1: the server's message for a landed re-sign this VM cannot finish yet.
  const [savePending, setSavePending] = useState<string | null>(null);
  // Review (1): the first-check effect reads the last check's save note here.
  const savePendingRef = useRef<string | null>(null);
  savePendingRef.current = savePending;
  // #6211 R20: this identity is already on the node, which is not a failure.
  const [alreadyConnected, setAlreadyConnected] = useState<string | null>(null);
  // #5354 (R15): with `alreadyConnected`, the existing account whose sign-in needs
  // renewing; the line then offers "Sign in again" for it.
  const [reSignOffer, setReSignOffer] = useState<string | null>(null);
  // #5354 (D3): a re-sign landed as another identity.
  const [identityNote, setIdentityNote] = useState<string | null>(null);
  // #5354 RF1 (f): a re-sign that finished here renewed this email; nothing was added.
  const [renewed, setRenewed] = useState<string | null>(null);
  // #5354 RF1 (g): the last re-sign started, kept after a refused or expired code
  // ends it, so the main button renews that account again instead of starting an add.
  const [retryReSign, setRetryReSign] = useState<{
    accountUuid: string;
    emailAddress?: string;
  } | null>(null);
  // #5354 RF1 (i): a start with no link waits for one check before it says the
  // sign-in page could not open: a rejoined sign-in may have landed already.
  const [inVmChecking, setInVmChecking] = useState<string | null>(null);
  const [saved, setSaved] = useState(0);
  // #6054 SINK-1: `saved` counts every add, for the footer's "N saved"; the
  // "Account added" line counts only adds on the node selected now, made since
  // it was picked: a node change resets it.
  const [savedHere, setSavedHere] = useState(0);
  // #6054 SINK-1: Done's failure line for a code exchange whose node the user
  // left while it ran, named for that node. A node change clears it, and so
  // does a new sign-in started on that node, as `begin` clears that node's own
  // error line.
  const [leftNodeError, setLeftNodeError] = useState<{
    nodeId: string | null;
    text: string;
  } | null>(null);
  // Bumped on every start and every node change: a start that resolves after the
  // node changed (or the modal closed) belongs to a discarded attempt (TR1-e).
  const attemptRef = useRef(0);
  const inVmRegisteredRef = useRef(false);
  const inVmStoppedRef = useRef(false);
  const countedInVmRef = useRef(new Set<string>());
  // #5354 RF1 (f): login tokens of re-signs (renewals), with the account's email.
  const reSignTokensRef = useRef(new Map<string, string | undefined>());
  const inVmInFlightRef = useRef(false);
  const inVmSubmittingRef = useRef(false);
  const onAddedRef = useRef(onAdded);
  onAddedRef.current = onAdded;
  const nodeName = node?.nodeLabel ?? "this node";

  const clearLink = useCallback(() => {
    setLoginToken(null);
    setAuthorizeUrl(null);
    setOlderSiblings([]);
    setCode("");
    setHint(null);
    setSigningIn(false);
    setSavePending(null);
  }, []);

  // #6211: a start's answer. A link means the paste view; none means the sign-in
  // page could not open, a degraded sign-in worth a row (kill switch, binary
  // drift, an older server). #5354 (M-SIGNIN): the step then shows a plain error
  // with Try again, which cancels this sign-in and starts the same one again.
  const applyInVmStart = useCallback((res: InVmLoginStartResponse) => {
    setInVm(res);
    if (res.reSignAccountUuid) {
      reSignTokensRef.current.set(res.loginToken, res.emailAddress);
      setRetryReSign({
        accountUuid: res.reSignAccountUuid,
        ...(res.emailAddress ? { emailAddress: res.emailAddress } : {}),
      });
    } else {
      setRetryReSign(null);
    }
    if (res.authorizeUrl) {
      setAuthorizeUrl(res.authorizeUrl);
      writePendingSignIn({
        provider: "anthropic",
        flow: "in-vm",
        loginToken: res.loginToken,
        authorizeUrl: res.authorizeUrl,
        expiresAt: Date.now() + IN_VM_PENDING_TTL_MS,
        ...(res.reSignAccountUuid
          ? { reSignAccountUuid: res.reSignAccountUuid }
          : {}),
      });
      return;
    }
    clearPendingSignIn();
    setInVmChecking(res.loginToken);
  }, []);

  // #6211: the in-VM sign-in has ended, whichever call found out.
  const endInVm = useCallback(() => {
    inVmStoppedRef.current = true;
    clearLink();
    setInVm(null);
    clearPendingSignIn();
  }, [clearLink]);

  // R4: a node change discards the started login. The in-VM sign-in is only
  // forgotten locally — the server keeps it resumable (#4349 CR-1).
  const nodeKey = node?.nodeId ?? null;
  // #6054: the node picked now, read after an await to place a success line.
  const nodeKeyRef = useRef(nodeKey);
  nodeKeyRef.current = nodeKey;
  // #5354 (R1, R9): the re-login link's account the step has already armed, once
  // per link (the effect below the restore sets it).
  const linkedReSignRef = useRef<string | null>(null);
  useEffect(() => {
    attemptRef.current += 1;
    // Review (3), R-2: a node change clears the armed link, so coming back offers
    // it again. Cleared here, in the effect declared first, so in the commit that
    // picks the node the link's effect runs after it and keeps its mark.
    linkedReSignRef.current = null;
    clearLink();
    setError(null);
    setInVm(null);
    setAlreadyConnected(null);
    setReSignOffer(null);
    setIdentityNote(null);
    setRenewed(null);
    setRetryReSign(null);
    setInVmChecking(null);
    setSavedHere(0);
    setLeftNodeError(null);
    inVmRegisteredRef.current = false;
    inVmStoppedRef.current = false;
  }, [nodeKey, clearLink]);

  // #6211: pick a sign-in back up after the page reloaded. Runs after the effect
  // above, which clears the step, and only on the UI host, which is the only node
  // a pending sign-in is ever stored for. An in-VM one is re-started, which the
  // server resumes; a web login's token still names its started login.
  const restoredRef = useRef(false);
  const isUiHost = node?.isUiHost === true;
  useEffect(() => {
    if (!isOpen || !isUiHost || restoredRef.current) return;
    restoredRef.current = true;
    const pending = readPendingSignIn();
    if (!pending) return;
    if (pending.flow === "oauth") {
      setLoginToken(pending.loginToken);
      setAuthorizeUrl(pending.authorizeUrl);
      setOlderSiblings(olderSiblingNames(pending.olderSiblingDaemons));
      return;
    }
    const attempt = ++attemptRef.current;
    setInVmStarting(true);
    setPickingUp(true);
    // #5354: a re-sign resumes as the re-sign of that account, never as an add.
    inVmLoginRef.current
      .start(
        pending.reSignAccountUuid
          ? { accountUuid: pending.reSignAccountUuid }
          : {}
      )
      .then(
        res => {
          if (attempt === attemptRef.current) applyInVmStart(res);
        },
        () => {
          if (attempt === attemptRef.current) clearPendingSignIn();
        }
      )
      .finally(() => {
        setInVmStarting(false);
        setPickingUp(false);
      });
  }, [isOpen, isUiHost, applyInVmStart]);

  useEffect(() => {
    if (isOpen) return;
    attemptRef.current += 1;
  }, [isOpen]);

  // #5354 (R1, R9, ER item 15): a re-login link that names a native account on the
  // UI host makes the step its re-sign: titled for it, the main button renews it.
  // Once per link; another account kind keeps the ordinary step.
  useEffect(() => {
    if (!isOpen || !isUiHost || !reSignAccountUuid || inVm) return;
    if (linkedReSignRef.current === reSignAccountUuid) return;
    const target = node?.accounts.find(
      a => a.accountUuid === reSignAccountUuid && a.authKind === "native"
    );
    if (!target) return;
    linkedReSignRef.current = reSignAccountUuid;
    setRetryReSign({
      accountUuid: target.accountUuid,
      emailAddress: target.emailAddress,
    });
  }, [isOpen, isUiHost, reSignAccountUuid, node, inVm]);

  // The body unmounts when the modal closes, so the effect above does not see that.
  // A start still running must not then write the cancelled sign-in back (R9). The
  // reset is for StrictMode's rehearsal, which would otherwise drop the restore.
  useEffect(
    () => () => {
      attemptRef.current += 1;
      restoredRef.current = false;
    },
    []
  );

  // #6211: one sign-in counts once. The server answers a repeat with the same account, so a poll
  // in flight, a cancel and a second tap of Start over can each report the one registration.
  const countInVmAccount = useCallback((token: string, here: boolean) => {
    if (countedInVmRef.current.has(token)) return;
    countedInVmRef.current.add(token);
    // #5354 RF1 (f): a renewal adds no account; it refreshes the page and says so.
    if (reSignTokensRef.current.has(token)) {
      if (here) {
        setRenewed(reSignTokensRef.current.get(token) ?? "this account");
        setRetryReSign(null);
      }
      onAddedRef.current();
      return;
    }
    setSaved(s => s + 1);
    if (here) setSavedHere(s => s + 1);
    onAddedRef.current();
  }, []);

  /** #5354: `reSignAccountUuid` signs that native account in again, in its own folder. */
  const begin = useCallback(
    async (opts: { reSignAccountUuid?: string } = {}) => {
      const attempt = ++attemptRef.current;
      setError(null);
      setAlreadyConnected(null);
      setReSignOffer(null);
      setIdentityNote(null);
      setRenewed(null);
      setInVmChecking(null);
      setLeftNodeError(prev =>
        prev && prev.nodeId === nodeKeyRef.current ? null : prev
      );
      clearLink();
      clearPendingSignIn();
      // #4349: Start over forgets the previous in-VM sign-in. Await the cancel: the
      // server resumes an unfinished sign-in, so a start sent first would resume
      // the one being cancelled. #6028: for the same reason a FAILED cancel must
      // not fall through to a start — stop and say so, keeping the old sign-in.
      if (inVm && !inVmRegisteredRef.current) {
        // The server forgets this sign-in partway through the await, and a poll firing
        // then would read that as the new sign-in having expired.
        inVmStoppedRef.current = true;
        const sentTo = nodeKeyRef.current;
        let finished: InVmLoginCancelResponse | null;
        try {
          finished = await inVmLoginRef.current.cancel(inVm.loginToken);
        } catch (err) {
          if (attempt !== attemptRef.current) return;
          inVmStoppedRef.current = false;
          // #5354 (M-SIGNIN): the Start over button left with the terminal view;
          // the line names no control, because the button beside it (Try again,
          // or Open a new sign-in link) already says what to do.
          setError(
            `The previous sign-in could not be cancelled, so a new one was not started (${errMessage(err, "unknown error")}).`
          );
          return;
        }
        // #6211: that sign-in had already finished, so the server kept it rather than
        // abandon it. There is nothing to start over; a discarded attempt still counts it.
        if (finished?.account) {
          countInVmAccount(inVm.loginToken, nodeKeyRef.current === sentTo);
        }
        if (attempt !== attemptRef.current) return;
        if (finished?.account) {
          inVmRegisteredRef.current = true;
          // #5354 (D3): a re-sign that landed as another identity says so here too.
          if (finished.identityChanged) {
            setIdentityNote(identityChangeLine(finished.identityChanged));
          }
          endInVm();
          return;
        }
        if (finished?.alreadyConnected) {
          endInVm();
          setAlreadyConnected(finished.alreadyConnected);
          setReSignOffer(finished.reSignAccountUuid ?? null);
          return;
        }
      }
      if (attempt !== attemptRef.current) return;
      setInVm(null);
      inVmRegisteredRef.current = false;
      inVmStoppedRef.current = false;
      try {
        const res = await start();
        if (attempt !== attemptRef.current) return;
        const older = olderSiblingNames(res.olderSiblingDaemons);
        setLoginToken(res.loginToken);
        if (!opts.reSignAccountUuid) setOwnToken(res.loginToken);
        setAuthorizeUrl(res.authorizeUrl);
        setOlderSiblings(older);
        // A remote node's login is not stored: the modal reopens on the UI host.
        if (node?.isUiHost) {
          writePendingSignIn({
            provider: "anthropic",
            flow: "oauth",
            loginToken: res.loginToken,
            authorizeUrl: res.authorizeUrl,
            expiresAt: Date.now() + OAUTH_PENDING_TTL_MS,
            ...(older.length > 0 ? { olderSiblingDaemons: older } : {}),
          });
        }
      } catch (err) {
        if (attempt !== attemptRef.current) return;
        if (errCode(err) === IN_VM_SIGN_IN_REQUIRED) {
          if (!node?.isUiHost) {
            // The in-VM directory must be created on the node that owns the VM;
            // the remote start was proxied before the local tenant check.
            setError(
              `${nodeName} signs in inside its VM · open ${nodeName}'s own Hapimatic to add the account`
            );
            return;
          }
          setInVmStarting(true);
          try {
            const res = await inVmLoginRef.current.start(
              opts.reSignAccountUuid
                ? { accountUuid: opts.reSignAccountUuid }
                : {}
            );
            if (attempt !== attemptRef.current) return;
            applyInVmStart(res);
          } catch (inner) {
            if (attempt !== attemptRef.current) return;
            setError(errMessage(inner, "Failed to start sign-in."));
          } finally {
            setInVmStarting(false);
          }
          return;
        }
        setError(errMessage(err, "Failed to start login."));
      }
    },
    [
      applyInVmStart,
      clearLink,
      countInVmAccount,
      endInVm,
      inVm,
      node?.isUiHost,
      nodeName,
      start,
    ]
  );

  /** #5354 (D3): the line a re-sign that landed as another identity shows. */
  const noteIdentity = useCallback((done: InVmSignedIn) => {
    if (done.identityChanged) {
      setIdentityNote(identityChangeLine(done.identityChanged));
    }
  }, []);

  // #4349: ask whether /login has finished in the VM. One check at a time
  // (TR1-e): the poll and the button must not overlap, or an `already_added`
  // answer to the second call would show an error after the account was added.
  // #6211: it also holds off while a pasted code is being submitted, whose own
  // answer settles the sign-in.
  const checkInVm = useCallback(
    async (token: string) => {
      if (
        inVmRegisteredRef.current ||
        inVmStoppedRef.current ||
        inVmInFlightRef.current ||
        inVmSubmittingRef.current
      )
        return;
      // A check still in flight when Start over runs belongs to the old sign-in;
      // its answer must not land on the new one.
      const attempt = attemptRef.current;
      const sentTo = nodeKeyRef.current;
      inVmInFlightRef.current = true;
      try {
        const answer = await inVmLoginRef.current.check(token);
        const stuck = answer && "savePending" in answer ? answer : null;
        const done = answer && "savePending" in answer ? null : answer;
        const account = done?.account ?? null;
        if (attempt !== attemptRef.current) {
          // #5467 S8: the answer belongs to a discarded attempt, so it must not
          // land on the new one — but an account it found WAS added, so count it
          // and refresh the page rather than hide it.
          // #6054: its line shows only on the node it was added on.
          if (account) {
            countInVmAccount(token, nodeKeyRef.current === sentTo);
          }
          return;
        }
        // PR A close, SF1: a landed re-sign this VM cannot finish yet shows the server's
        // message; a plain wait stays quiet.
        if (!account) {
          const note = stuck?.savePending ?? null;
          // #5354 R-3: the first check's settle step reads the ref before the render
          // that would set it, so the check sets it here too.
          savePendingRef.current = note;
          setSavePending(note);
        }
        if (account && !inVmRegisteredRef.current) {
          inVmRegisteredRef.current = true;
          // A Done pressed before /login finished left "not finished" on screen.
          setError(null);
          clearLink();
          setInVm(null);
          clearPendingSignIn();
          if (done) noteIdentity(done);
          countInVmAccount(token, true);
        }
      } catch (err) {
        if (attempt !== attemptRef.current) return;
        // A rate limit, a server error or a dropped connection is not an
        // answer: keep waiting.
        if (errCode(err) === "already_added") {
          endInVm();
          setAlreadyConnected(errMessage(err, "Already connected."));
          setReSignOffer(reSignOfferFrom(err) ?? null);
        } else if (errCode(err) === "exchange_failed") {
          endInVm();
          // #6275 S12: show the server's own message, which names the cause when it can read one.
          setError(
            errMessage(err, "That code was not accepted · open a new link")
          );
        } else if (!isTransientCheckError(err)) {
          inVmStoppedRef.current = true;
          // #5354 RF1 (l): the save note belongs to a sign-in still running; this one ended.
          setSavePending(null);
          setError(errMessage(err, "Sign-in failed."));
        }
      } finally {
        inVmInFlightRef.current = false;
      }
    },
    [clearLink, countInVmAccount, endInVm, noteIdentity]
  );

  useEffect(() => {
    if (!isOpen || !inVm) return;
    const timer = setInterval(
      () => void checkInVm(inVm.loginToken),
      IN_VM_CHECK_INTERVAL_MS
    );
    return () => clearInterval(timer);
  }, [isOpen, inVm, checkInVm]);

  // #5354 RF1 (i): a start with no link checks once first. A sign-in that already
  // landed (a rejoin after a reload) finishes here; only one that did not shows
  // the page error, and only then is the degraded start reported.
  useEffect(() => {
    const token = inVmChecking;
    if (!token || inVm?.loginToken !== token) return;
    let live = true;
    void checkInVm(token).finally(() => {
      // Still on this sign-in, not registered, not ended by its answer and not a
      // landed sign-in waiting to be saved: the page really could not open.
      if (
        live &&
        !inVmRegisteredRef.current &&
        !inVmStoppedRef.current &&
        !savePendingRef.current
      ) {
        errorReporter.report({
          message: "In-VM sign-in started with no link; showing Try again",
          category: "accounts",
          severity: "warn",
        });
      }
      setInVmChecking(cur => (cur === token ? null : cur));
    });
    return () => {
      live = false;
    };
  }, [inVmChecking, inVm, checkInVm]);

  /**
   * #6211: pass a pasted code to the binary on the VM. The flow is one-shot, so
   * only a malformed paste keeps the link. Resolves the number of problems; a
   * sign-in still running is not one, but it keeps the modal open.
   */
  const submitInVmCode = useCallback(
    async (token: string, pasted: string): Promise<number> => {
      const attempt = attemptRef.current;
      inVmSubmittingRef.current = true;
      setInVmSubmitting(true);
      setError(null);
      setHint(null);
      setSigningIn(false);
      setSavePending(null);
      try {
        const done = await inVmLoginRef.current.submit(token, pasted);
        const account = done?.account ?? null;
        if (attempt !== attemptRef.current) {
          // The account WAS added, on a sign-in the user has since left.
          if (account) countInVmAccount(token, false);
          return 0;
        }
        if (!account) {
          setSigningIn(true);
          return 1;
        }
        // A poll that was already in flight may have registered it first.
        if (!inVmRegisteredRef.current) {
          inVmRegisteredRef.current = true;
          if (done) noteIdentity(done);
          countInVmAccount(token, true);
        }
        clearLink();
        setInVm(null);
        clearPendingSignIn();
        return 0;
      } catch (err) {
        if (attempt !== attemptRef.current) return 0;
        const c = errCode(err);
        if (c === "invalid_code") {
          setError(
            errMessage(err, "That code was not accepted · paste it again")
          );
          return 1;
        }
        if (c === "already_added") {
          endInVm();
          setAlreadyConnected(errMessage(err, "Already connected."));
          setReSignOffer(reSignOfferFrom(err) ?? null);
          // Not a problem, but Done must not close over the line that says so.
          return 1;
        }
        if (c === "exchange_failed" || c === "expired_state") {
          endInVm();
          // #6275 S12: show the server's own message for a failed exchange.
          setError(
            c === "exchange_failed"
              ? errMessage(err, "That code was not accepted · open a new link")
              : "This sign-in expired · open a new link"
          );
          return 1;
        }
        // No answer: the code may have gone through, so the poll stays on it and
        // the link stays up. A second press cannot write the code twice.
        setError("No answer from this VM · the sign-in may still finish");
        return 1;
      } finally {
        inVmSubmittingRef.current = false;
        setInVmSubmitting(false);
      }
    },
    [clearLink, countInVmAccount, endInVm, noteIdentity]
  );

  /**
   * Done's half (R7): complete the pasted code, if any. Resolves the number of
   * problems (0 or 1). The token is single-use even on a rejected code, so any
   * failure except `invalid_code` needs a fresh link.
   */
  const runDone = useCallback(async (): Promise<number> => {
    const trimmed = code.trim();
    if (inVm && !inVmRegisteredRef.current) {
      if (!inVm.authorizeUrl) {
        // #5354 (M-SIGNIN): no sign-in page, so nothing to finish here; the step
        // already shows this line with Try again.
        if (!error) setError(IN_VM_SIGN_IN_PAGE_UNAVAILABLE);
        return 1;
      }
      if (!trimmed) {
        setError(
          "Paste the authorization code, or press Cancel and come back to it"
        );
        return 1;
      }
      if (/^\d+$/.test(trimmed)) {
        setError(null);
        setHint(NOT_AN_AUTHORIZATION_CODE_HINT);
        return 1;
      }
      return await submitInVmCode(inVm.loginToken, trimmed);
    }
    if (!loginToken) return 0;
    if (!trimmed) {
      // Operator ruling 2026-10-18 (#4464): an opened link that Done would
      // drop is a problem, the same as a pending ChatGPT sign-in.
      setError(
        "Paste the authorization code, or press Cancel to discard this sign-in"
      );
      return 1;
    }
    setError(null);
    setHint(null);
    if (/^\d+$/.test(trimmed)) {
      setHint(NOT_AN_AUTHORIZATION_CODE_HINT);
      return 1;
    }
    // #6054 SINK-1: the node radios stay enabled while Done runs (#5467 D9), so
    // the answer can arrive after a node change. The token alone routes the
    // exchange, so it belongs to the node it was sent to, never the new one.
    const attempt = attemptRef.current;
    const sentTo = nodeKeyRef.current;
    try {
      await complete({ loginToken, code: trimmed });
      if (attempt !== attemptRef.current) {
        // The account WAS added on the node the code was sent to: count it
        // and refresh the page (as checkInVm's stale branch does, #5467 S8).
        // Its line shows only if that node is picked again by now.
        setSaved(s => s + 1);
        if (nodeKeyRef.current === sentTo) setSavedHere(s => s + 1);
        onAddedRef.current();
        // Its stored entry names a token that is now spent; a newer one is not ours.
        if (readPendingSignIn()?.loginToken === loginToken) {
          clearPendingSignIn();
        }
        return 0;
      }
      clearLink();
      clearPendingSignIn();
      setSaved(s => s + 1);
      setSavedHere(s => s + 1);
      onAddedRef.current();
      return 0;
    } catch (err) {
      if (attempt !== attemptRef.current) {
        setLeftNodeError({
          nodeId: sentTo,
          text: leftNodeDoneError(err, nodeName),
        });
        return 1;
      }
      const c = errCode(err);
      if (c === "invalid_code") {
        setError(
          errMessage(err, "That code was not accepted · paste it again")
        );
        return 1;
      }
      clearLink();
      clearPendingSignIn();
      if (c === "login_session_lost") {
        setError(
          `the sign-in on ${nodeName} expired or the node restarted · open a new link`
        );
      } else if (c === "login_outcome_unknown" || c === undefined) {
        // Never auto-retry: the login may have succeeded on that node.
        setError(
          `no answer from ${nodeName} · check its accounts before retrying`
        );
      } else {
        setError(`${errMessage(err, "Login failed.")} · open a new link`);
      }
      return 1;
    }
  }, [
    clearLink,
    code,
    complete,
    error,
    inVm,
    loginToken,
    nodeName,
    submitInVmCode,
  ]);

  const pending = Boolean(inVm && !inVmRegisteredRef.current);
  // #5467 S12: the problem lines this step shows now. The modal's banner counts
  // these live, so a line that clears (a node change, a new link, a finished
  // sign-in) leaves the count at once.
  const problemCount =
    (error !== null || hint !== null ? 1 : 0) +
    (leftNodeError !== null ? 1 : 0);
  // #7139 (R5, R6): the store account a re-login link names, while the selected
  // node holds it and nothing was saved. Display only: the in-place re-sign is for
  // native accounts, so this one never reaches begin(). Not while the window goes
  // on with a sign-in it did not begin: for whom that one was begun is not known
  // here, and a wrong name is worse than none. An in-VM one never has a token: it
  // is starting while the server picks it up, and the view looks at `inVm` after.
  const linkedStoreEmail =
    (reSignAccountUuid &&
      savedHere === 0 &&
      (loginToken === null || loginToken === ownToken) &&
      !inVmStarting &&
      node?.accounts.find(
        a => a.accountUuid === reSignAccountUuid && a.authKind === "oauth"
      )?.emailAddress) ||
    null;
  return {
    loginToken,
    authorizeUrl,
    olderSiblings,
    code,
    setCode,
    error,
    hint,
    leftNodeError,
    problemCount,
    inVm,
    /** #6211: this in-VM sign-in shows its link and code field. #5354 (M-SIGNIN):
     *  without a link it shows the plain error and Try again instead. */
    inVmPaste: Boolean(inVm?.authorizeUrl),
    /** #5354 RF1 (i): the first check of a start that brought no link is running. */
    inVmChecking: inVmChecking !== null,
    signingIn,
    savePending,
    alreadyConnected,
    reSignOffer,
    identityNote,
    renewed,
    retryReSign: pickingUp ? null : retryReSign,
    linkedStoreEmail,
    isStarting: isStarting || inVmStarting || inVmChecking !== null,
    isCompleting: isCompleting || inVmSubmitting,
    begin,
    checkInVm,
    runDone,
    saved,
    savedHere,
    pending,
  };
}

export function AnthropicStepView(props: {
  step: AnthropicStep;
  node: LoginNode | null;
  /** #5467 S8: Done is running — no new link or sign-in, and the code is not
   *  editable. */
  locked: boolean;
}) {
  const { step, node, locked } = props;
  const canStart = Boolean(node && node.disabledReason === null);
  const nodeName = node?.nodeLabel ?? "this node";
  // #5354: a running re-sign restarts as the re-sign of the same account, and
  // (RF1 g) so does one a refused or expired code just ended: never an add.
  // A running sign-in's own kind wins: a running add is never retitled (review 3).
  const reSigning = step.inVm
    ? step.inVm.reSignAccountUuid
    : step.retryReSign?.accountUuid;
  const restart = () =>
    void step.begin(reSigning ? { reSignAccountUuid: reSigning } : {});
  const reSignTitle = reSigning ? (
    <p className="min-w-0 font-medium" data-testid="anthropic-resign-title">
      <SignInAgainLabel
        email={
          step.inVm?.emailAddress ??
          step.retryReSign?.emailAddress ??
          "this account"
        }
      />
    </p>
  ) : null;
  const now = Date.now();
  // #5354 (R16): each native account on the UI host can be signed in again, in
  // its own folder. Shown while no sign-in is running.
  const reSignTargets =
    node?.isUiHost && !step.inVm && !step.authorizeUrl
      ? node.accounts.filter(a => a.authKind === "native")
      : [];
  // On a phone these lines land below the dialog's fold, under a banner that only
  // counts them, so the reason for a refused Done would be off screen.
  const messageRef = useRef<HTMLDivElement>(null);
  // #5354 (M-SIGNIN): the no-link view's line shows before any error is set.
  // RF1 (i): not while the first check of a linkless start runs.
  const pageUnavailable = Boolean(
    step.inVm && !step.inVmPaste && !step.inVmChecking && !step.savePending
  );
  useEffect(() => {
    if (step.hint || step.error || pageUnavailable) {
      messageRef.current?.scrollIntoView?.({ block: "nearest" });
    }
  }, [step.hint, step.error, pageUnavailable]);
  // #6054 SINK-1: in both views, because Done counts it as a problem and the
  // in-VM sign-in can open on the UI host while it is still shown.
  const leftNodeLine = step.leftNodeError && (
    <div
      className="rounded-md bg-red-900/20 p-2 text-red-400"
      role="alert"
      data-testid="anthropic-left-node-error"
    >
      {step.leftNodeError.text}
    </div>
  );
  if (pageUnavailable) {
    // #5354 (M-SIGNIN, Matt's requirement): no sign-in page means no in-app
    // sign-in, so the user gets a plain error and Try again, which cancels this
    // sign-in and starts the same one (a re-sign keeps its folder, R12). The
    // start answer's command stays in the API for operators and support only.
    return (
      <div
        className="flex flex-col gap-3"
        data-testid="in-vm-sign-in-unavailable"
      >
        {reSignTitle}
        <div
          ref={messageRef}
          className="rounded-md bg-red-900/20 p-2 text-red-400"
          role="alert"
        >
          {step.error ?? IN_VM_SIGN_IN_PAGE_UNAVAILABLE}{" "}
          <Button
            type="button"
            variant="ghostStatic"
            onClick={restart}
            disabled={locked || step.isStarting}
            className="h-auto p-0 font-normal text-red-400 underline hover:text-red-400"
            data-testid="in-vm-try-again"
          >
            Try again
          </Button>
        </div>
        {leftNodeLine}
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-3" data-testid="anthropic-login-step">
      {reSignTitle}
      {step.savedHere > 0 && (
        <p className="text-[var(--status-ok)]" role="status">
          {step.savedHere === 1
            ? "Account added"
            : `${step.savedHere} accounts added`}
        </p>
      )}
      {step.renewed && (
        <p
          className="text-[var(--status-ok)]"
          role="status"
          data-testid="anthropic-renewed"
        >
          {`Signed in again to ${step.renewed}`}
        </p>
      )}
      {step.identityNote && (
        <p
          className="text-[var(--status-warn)]"
          role="status"
          data-testid="anthropic-identity-changed"
        >
          {step.identityNote}
        </p>
      )}
      {step.alreadyConnected && step.reSignOffer ? (
        // #5354 (R15): connected, but its sign-in needs renewing.
        <div className="flex flex-col items-start gap-1">
          <p
            className="text-[var(--status-warn)]"
            role="status"
            data-testid="anthropic-already-connected"
          >
            {step.alreadyConnected}
          </p>
          <Button
            type="button"
            variant="outline"
            disabled={!canStart || step.isStarting || locked}
            onClick={() =>
              step.reSignOffer &&
              void step.begin({ reSignAccountUuid: step.reSignOffer })
            }
            data-testid="anthropic-resign-offer"
          >
            Sign in again
          </Button>
        </div>
      ) : (
        step.alreadyConnected && (
          <p
            className="text-[var(--status-ok)]"
            role="status"
            data-testid="anthropic-already-connected"
          >
            {step.alreadyConnected}
          </p>
        )
      )}
      {reSignTargets.length > 0 && (
        <ul className="flex flex-col gap-1" data-testid="anthropic-resign-rows">
          {reSignTargets.map(a => {
            // #5354 RF1 (a): the row carries the account's health (R10, R9).
            const ending = a.needsRelogin ? null : computeSignInEnding(a, now);
            return (
              <li key={a.accountUuid}>
                <HoverTooltipButton
                  type="button"
                  // RF1 (b): the whole sentence, since the label splits the
                  // address; review (4): with the row's marker (WCAG 2.5.3).
                  aria-label={`Sign in again to ${a.emailAddress}${
                    a.needsRelogin
                      ? ", re-login"
                      : ending
                        ? `, ${ending.state === "due" ? "due" : `${ending.daysLeft}d left`}`
                        : ""
                  }`}
                  content={`Run Claude Code's sign-in again for ${a.emailAddress}, in its own folder on this VM`}
                  disabled={!canStart || step.isStarting || locked}
                  onClick={() =>
                    void step.begin({ reSignAccountUuid: a.accountUuid })
                  }
                  className="flex w-full min-w-0 items-center gap-2 rounded-md border border-[var(--app-border)] px-2 py-[var(--row-padding-y)] text-left hover:bg-[var(--app-secondary-bg)] disabled:opacity-50"
                  data-testid="anthropic-resign-row"
                >
                  <RotateCcw
                    aria-hidden="true"
                    className="h-3.5 w-3.5 shrink-0 text-[var(--app-hint)]"
                  />
                  <SignInAgainLabel email={a.emailAddress} />
                  {a.needsRelogin ? (
                    <span
                      className="ml-auto shrink-0 font-mono text-[length:var(--text-caption)] text-[var(--accent-rose-400)]"
                      data-testid="anthropic-resign-relogin"
                    >
                      re-login
                    </span>
                  ) : ending ? (
                    <span
                      className="ml-auto shrink-0 font-mono text-[length:var(--text-caption)] text-[var(--status-warn)]"
                      data-testid="anthropic-resign-ending"
                    >
                      {ending.state === "due"
                        ? "due"
                        : `${ending.daysLeft}d left`}
                    </span>
                  ) : null}
                </HoverTooltipButton>
              </li>
            );
          })}
        </ul>
      )}
      {!reSignTitle && !step.inVm && step.linkedStoreEmail && (
        // #7139: directly above the button it speaks of, below the rows that sign
        // other (native) accounts in.
        <p className="min-w-0 font-medium" data-testid="anthropic-linked-store">
          <SignInAgainLabel email={step.linkedStoreEmail} />
        </p>
      )}
      <Button
        type="button"
        className="w-full"
        disabled={!canStart || step.isStarting || locked}
        onClick={restart}
        data-testid="open-sign-in-link"
      >
        {step.isStarting
          ? "Preparing sign-in…"
          : step.authorizeUrl
            ? "Open a new sign-in link"
            : reSigning
              ? "Sign in again"
              : "Sign in to Claude Code"}
      </Button>
      {step.authorizeUrl && (
        <>
          {step.olderSiblings.length > 0 && (
            // #6161 R19: a warning, never a refusal. It wraps rather than
            // truncates: a status row has no tap-open tooltip, so a cut line
            // would hide its clauses on a phone.
            <p
              role="status"
              className="flex items-start gap-1.5 text-[var(--status-warn)]"
              data-testid="anthropic-older-siblings"
            >
              <AlertTriangle
                aria-hidden="true"
                className="mt-0.5 h-3.5 w-3.5 shrink-0"
              />
              <span className="min-w-0 break-words">
                Older Hapimatic running on {nodeName}:{" "}
                {step.olderSiblings.join(", ")} · it can copy the terminal login
                back over this sign-in · the sign-in still goes ahead
              </span>
            </p>
          )}
          <ol className="list-decimal space-y-2 pl-5 text-[var(--app-hint)]">
            <li>
              Open the Anthropic sign-in page:
              <div className="mt-1 flex flex-wrap items-center gap-2">
                <a
                  href={step.authorizeUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="break-all text-[var(--app-link)] underline"
                >
                  Open sign-in page
                </a>
                <CopyButton text={step.authorizeUrl} label="Copy link" />
              </div>
            </li>
            <li>
              Sign in. To add a different account than the one already signed
              in, use the “Switch account” link on that page. If claude.com
              emails you a 6-digit code, enter it there on claude.com — not
              here.
            </li>
            <li>
              Click Authorize, copy the long authorization code Anthropic shows,
              paste it below and press Done. It works once and expires in a few
              minutes.
            </li>
          </ol>
          <div className="flex flex-col gap-1">
            <label htmlFor="oauth-code" className="font-medium">
              Authorization code
            </label>
            <input
              autoCapitalize="none"
              id="oauth-code"
              type="text"
              autoComplete="off"
              spellCheck={false}
              value={step.code}
              disabled={locked}
              onChange={e => step.setCode(e.target.value)}
              placeholder="Paste the whole code, including the part after #"
              className={INPUT_CLASS}
              style={{ fontSize: "16px" }}
            />
          </div>
        </>
      )}
      {(step.signingIn || step.savePending) && (
        <p
          role="status"
          className="text-[var(--app-hint)]"
          data-testid="anthropic-signing-in"
        >
          {step.savePending ?? "Still signing in… this finishes on its own"}
        </p>
      )}
      {(step.hint || step.error) && (
        <div ref={messageRef} className="flex flex-col gap-3">
          {step.hint && (
            <div
              role="status"
              className="rounded-md border border-[var(--app-border)] bg-[var(--app-secondary-bg)] p-2 text-[var(--app-fg)]"
            >
              {step.hint}
            </div>
          )}
          {step.error && (
            <div
              className="rounded-md bg-red-900/20 p-2 text-red-400"
              role="alert"
              data-testid="anthropic-login-error"
            >
              {step.error}
            </div>
          )}
        </div>
      )}
      {leftNodeLine}
    </div>
  );
}
