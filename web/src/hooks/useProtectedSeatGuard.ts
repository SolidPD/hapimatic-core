// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The web app's one protected-seat confirm (#7405, R8; PR-1 form).
 *
 * A module-level prompt store holds the confirms waiting for the operator: one
 * is open at a time, and a second refusal that arrives while one is open waits
 * its turn. `requestProtectedSeatConfirm` resolves true on Confirm and false on
 * Cancel; `ProtectedSeatConfirmHost` (the app's one dialog) reads the open
 * prompt through {@link useProtectedSeatPrompt} and registers the store as the
 * API client's `onProtectedSeatRefused`.
 *
 * {@link useProtectedSeatToggle} is the session header's "Protect this session"
 * (or "Remove protection") kebab entry: it asks through the same store, then
 * sets the flag with the confirm and refreshes the session's queries.
 *
 * PR-2 (R8, R9): {@link runProtectedChange} and {@link useProtectedSeatGuard}
 * ask BEFORE the request, send it once with the confirm, and hold the
 * "protected-change" mark in the session-action pending store while it runs,
 * so every control reads one change at a time; PR-1's client-level confirm
 * stays the backstop for a trigger that missed this.
 */
import {
  createElement,
  useCallback,
  useMemo,
  useSyncExternalStore,
} from "react";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import {
  isProtectedSeat,
  readProtectedSeatQueueHold,
  type ProtectedSeatAction,
} from "@hapi/protocol";
import type { ApiClient } from "@/api/client";
import { apiErrorMessage } from "@/lib/apiErrorMessage";
import { queryKeys } from "@/lib/query-keys";
import { getSessionTitle } from "@/lib/sessionHelpers";
import {
  clearActionPending,
  getActionPendingSnapshot,
  isProtectedChangePending,
  markActionPending,
  subscribeActionPending,
} from "@/lib/session-action-pending";
import { LockIcon, LockOpenIcon } from "@/components/icons";
import { useToast } from "@/components/Toast";
import type { SessionKebabEntry } from "@/components/session/SessionKebabMenu";

/** What the operator is asked to confirm: the session and the change. */
export type ProtectedSeatConfirmPrompt = {
  sessionId: string;
  sessionName: string;
  /** A `ProtectedSeatAction`, as the server or the caller names it. */
  action: string;
  /** The server's refusal text, when the prompt comes from a refusal. */
  error?: string;
  /** N5: a seat of another node, whose running state the hub reads from its
   *  poll; the payment and model lines then say what happens either way. */
  uncertain?: boolean;
  /** set-flag only: the value it sets, so a set and a clear never read alike. */
  value?: boolean;
  /** config-restart only (fix round 2, A-1): the change does not restart now. */
  effect?: ConfigChangeEffect;
  /**
   * A set-flag clear only (fix round 4): held messages the drain then sends,
   * or "unknown" while the queue read has not answered (3 s at most) or failed.
   */
  heldCount?: number | "unknown";
};

/**
 * Fix round 2 (A-1): what a model or effort change does to a seat the page
 * reads: `in-place` (the SDK launcher changes it and it stays connected) or
 * `next-start` (the seat has stopped; it applies when it next comes up).
 * `undefined`: it restarts now (a running tmux or pty seat), the server's
 * `configChangeRestarts` (`server/src/sync/protectedSeat.ts`).
 */
export type ConfigChangeEffect = "in-place" | "next-start";

/** {@link ConfigChangeEffect} of a seat, by its running state and launcher. */
export function configChangeEffect(seat: {
  active?: boolean;
  launcherKind?: string | null;
}): ConfigChangeEffect | undefined {
  if (seat.active === false) return "next-start";
  const kind = seat.launcherKind;
  return kind === "tmux" || kind === "pty" ? undefined : "in-place";
}

/** DX-A: the prompt that says one restarting change per Apply; sends nothing. */
export const PROTECTED_ONE_CHANGE = "one-change";

/** The open prompt, as the host reads it; `id` settles exactly this one. */
export type OpenProtectedSeatPrompt = {
  readonly id: number;
  readonly prompt: ProtectedSeatConfirmPrompt;
};

type PromptEntry = OpenProtectedSeatPrompt & {
  readonly resolve: (confirmed: boolean) => void;
};

let queue: readonly PromptEntry[] = [];
let nextPromptId = 1;
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** The open prompt (the head of the queue), or null when none waits. */
export function getOpenProtectedSeatPrompt(): OpenProtectedSeatPrompt | null {
  return queue[0] ?? null;
}

/**
 * Ask the operator to confirm one change to a protected session. Resolves
 * true on Confirm, false on Cancel; a prompt asked while another is open
 * waits until that one is settled.
 */
export function requestProtectedSeatConfirm(
  prompt: ProtectedSeatConfirmPrompt,
  /** Told the prompt's id at once, so its words can change while it waits. */
  onQueued?: (id: number) => void
): Promise<boolean> {
  return new Promise<boolean>(resolve => {
    const id = nextPromptId++;
    queue = [...queue, { id, prompt, resolve }];
    onQueued?.(id);
    emit();
  });
}

/**
 * Fix round 4: change the words of the waiting prompt `id` (the held count
 * fills in when the queue read answers). A settled id is a no-op.
 */
export function updateProtectedSeatPrompt(
  id: number,
  patch: Partial<ProtectedSeatConfirmPrompt>
): void {
  if (!queue.some(entry => entry.id === id)) return;
  queue = queue.map(entry =>
    entry.id === id
      ? { ...entry, prompt: { ...entry.prompt, ...patch } }
      : entry
  );
  emit();
}

/**
 * Settle the open prompt `id` (true = Confirm). Any other id is a no-op, so a
 * dialog's close that follows its own Confirm never cancels the next prompt.
 */
export function settleProtectedSeatPrompt(
  id: number,
  confirmed: boolean
): void {
  const head = queue[0];
  if (!head || head.id !== id) return;
  queue = queue.slice(1);
  emit();
  head.resolve(confirmed);
}

/** Cancel every waiting prompt (the host's unmount, and test cleanup). */
export function cancelProtectedSeatPrompts(): void {
  const pending = queue;
  if (pending.length === 0) return;
  queue = [];
  emit();
  for (const entry of pending) entry.resolve(false);
}

/** The open prompt, re-rendering the reader when it changes. */
export function useProtectedSeatPrompt(): OpenProtectedSeatPrompt | null {
  return useSyncExternalStore(
    subscribe,
    getOpenProtectedSeatPrompt,
    getOpenProtectedSeatPrompt
  );
}

/** What the dialog shows: its title, its body and its confirm button. */
export type ProtectedSeatDialogText = {
  title: string;
  body: string;
  button: string;
};

const RESTART_WORDS = {
  title: "Restart a protected session?",
  body: "This restarts it.",
  button: "Restart",
};
const BILLING_TITLE = "Switch a protected session?";

/**
 * N18: no possessive; the name is the subject of the body and the verb is on
 * the button, as the app's other confirms read.
 */
const DIALOG_WORDS: Record<ProtectedSeatAction, ProtectedSeatDialogText> = {
  abort: {
    title: "Interrupt a protected session?",
    body: "This interrupts its turn; it stays connected.",
    button: "Stop turn",
  },
  archive: {
    title: "Disconnect a protected session?",
    body: "This ends it. You can reconnect it later.",
    button: "Disconnect",
  },
  delete: {
    title: "Delete a protected session?",
    body: "This deletes it and its history. It cannot be reconnected.",
    button: "Delete",
  },
  "switch-mode": RESTART_WORDS,
  relaunch: RESTART_WORDS,
  "config-restart": RESTART_WORDS,
  "token-refresh": RESTART_WORDS,
  "payment-switch": {
    title: BILLING_TITLE,
    body: "This changes how it is billed and restarts it.",
    button: "Switch and restart",
  },
  "payment-stage": {
    title: BILLING_TITLE,
    body: "This changes how it is billed from its next start. It does not restart now.",
    button: "Switch",
  },
  "set-flag": {
    title: "Remove protection?",
    body: "It will stop asking before those changes.",
    button: "Remove protection",
  },
  "context-reset": {
    title: "Reset a protected session?",
    body: "This clears its conversation; it stays connected.",
    button: "Reset context",
  },
  // Fix round 3 (pin-ezq2fnwuck): a command the list does not know.
  "session-command": {
    title: "Command a protected session?",
    body: "This runs a command in it. A command can end, reset or change it.",
    button: "Run command",
  },
};

/** Fix round 2 (A-1): a model or effort change that does not restart now. */
const CONFIG_EFFECT_WORDS: Record<ConfigChangeEffect, ProtectedSeatDialogText> =
  {
    "in-place": {
      title: "Change a protected session?",
      body: "This changes its model or effort; it stays connected.",
      button: "Change",
    },
    "next-start": {
      title: "Change a protected session?",
      body: "This changes its model or effort when it next comes up. It does not restart now.",
      button: "Change",
    },
  };

/** N5: what a payment or model change does to a seat whose state is unsure. */
const UNCERTAIN_BODY: Partial<Record<ProtectedSeatAction, string>> = {
  "payment-switch":
    "This changes how it is billed. If it is running, it restarts now; if it has stopped, the change waits for its next start.",
  "payment-stage":
    "This changes how it is billed. If it is running, it restarts now; if it has stopped, the change waits for its next start.",
  "config-restart":
    "This changes its model or effort. If it is running, it may restart now; if it has stopped, it applies at its next start.",
};

/** The dialog's words for one prompt (#7405 PR-2, N18, N5, DX-A). */
export function protectedSeatDialogText(
  prompt: ProtectedSeatConfirmPrompt
): ProtectedSeatDialogText {
  const name = `"${prompt.sessionName || prompt.sessionId}"`;
  if (prompt.action === PROTECTED_ONE_CHANGE) {
    return {
      title: "One restarting change at a time",
      body: `${name} is protected, so one restarting change goes to it per Apply. Keep one of these changes, apply it, then apply the next.`,
      button: "OK",
    };
  }
  if (prompt.action === "set-flag" && prompt.value === true) {
    return {
      title: "Protect this session?",
      body: `${name} will be protected. It will ask here before each restart, disconnect, delete or billing change.`,
      button: "Protect",
    };
  }
  if (
    prompt.action === "config-restart" &&
    prompt.effect &&
    !prompt.uncertain
  ) {
    const words = CONFIG_EFFECT_WORDS[prompt.effect];
    return { ...words, body: `${name} is protected. ${words.body}` };
  }
  const known = Object.hasOwn(DIALOG_WORDS, prompt.action);
  const action = prompt.action as ProtectedSeatAction;
  const words = known
    ? DIALOG_WORDS[action]
    : {
        title: "Change a protected session?",
        body: "This changes it.",
        button: "Confirm",
      };
  const unsure = prompt.uncertain && known ? UNCERTAIN_BODY[action] : undefined;
  // Fix round 4: a clear lets the drain send what the protection held.
  const held = prompt.action === "set-flag" && prompt.value === false;
  const count = held ? prompt.heldCount : undefined;
  const sends =
    count === "unknown"
      ? ` ${HELD_COUNT_UNKNOWN_TEXT}`
      : count !== undefined && count > 0
        ? ` ${count} held message${count === 1 ? "" : "s"} in its queue will then be sent.`
        : "";
  return {
    title: words.title,
    body: `${name} is protected. ${unsure ?? words.body}${sends}`,
    button: unsure && action.startsWith("payment-") ? "Switch" : words.button,
  };
}

/** A session as the confirm reads it: its id and its flag. */
export type ProtectedSeatSubject = {
  id: string;
  protectedSeat?: boolean | null;
};

/** How a change is named in its confirm. */
export type ProtectedRunOptions = {
  sessionName?: string;
  uncertain?: boolean;
  value?: boolean;
  effect?: ConfigChangeEffect;
};

/** A run's outcome: sent (with the call's answer), or nothing sent. */
export type ProtectedRunResult<T> = { sent: true; value: T } | { sent: false };

/** Seats whose confirmed change is running now: id -> its confirm. */
const activeConfirms = new Map<string, string>();

/**
 * The confirm of a change to this session that the operator confirmed and that
 * is running now, for a call made inside it (the Session Configuration Apply
 * sends several); undefined otherwise.
 */
export function activeProtectedConfirm(sessionId: string): string | undefined {
  return activeConfirms.get(sessionId);
}

/** The prompt of one change, with only the fields that are set. */
function promptFor(
  subject: ProtectedSeatSubject,
  action: string,
  options: ProtectedRunOptions | undefined
): ProtectedSeatConfirmPrompt {
  return {
    sessionId: subject.id,
    sessionName: options?.sessionName ?? "",
    action,
    ...(options?.uncertain ? { uncertain: true } : {}),
    ...(options?.value !== undefined ? { value: options.value } : {}),
    ...(options?.effect ? { effect: options.effect } : {}),
  };
}

/**
 * #7405 PR-2 (R8): one change to a session. An unprotected session (R10) sends
 * at once with no confirm. A protected one asks BEFORE any request, then sends
 * `call(session id)` once (the id is its confirm) while the "protected-change"
 * mark is held; Cancel sends nothing. A second change while one is running
 * sends nothing and asks nothing (one change at a time, R9).
 */
export async function runProtectedChange<T>(
  subject: ProtectedSeatSubject,
  action: ProtectedSeatAction,
  call: (protectedConfirm?: string) => Promise<T>,
  options?: ProtectedRunOptions
): Promise<ProtectedRunResult<T>> {
  if (!isProtectedSeat(subject)) {
    return { sent: true, value: await call(undefined) };
  }
  const id = subject.id;
  if (isProtectedChangePending(id)) return { sent: false };
  const confirmed = await requestProtectedSeatConfirm(
    promptFor(subject, action, options)
  );
  if (!confirmed || isProtectedChangePending(id)) return { sent: false };
  markActionPending(id, "protected-change");
  activeConfirms.set(id, id);
  try {
    return { sent: true, value: await call(id) };
  } finally {
    activeConfirms.delete(id);
    clearActionPending(id, "protected-change");
  }
}

/**
 * #7405 PR-2 (Task 12): one change from a mutation hook. Inside a confirmed
 * change to this session that is running now (the Session Configuration
 * Apply, a header flow that already asked), it sends at once with that
 * confirm and asks nothing; otherwise it goes through
 * {@link runProtectedChange}. Resolves undefined when nothing was sent.
 */
export async function guardedProtectedChange<T>(
  subject: ProtectedSeatSubject,
  action: ProtectedSeatAction,
  call: (protectedConfirm?: string) => Promise<T>,
  options?: ProtectedRunOptions
): Promise<T | undefined> {
  const running = activeProtectedConfirm(subject.id);
  if (running !== undefined) return call(running);
  const result = await runProtectedChange(subject, action, call, options);
  return result.sent ? result.value : undefined;
}

/**
 * The trailing confirm argument of a call made inside a running confirmed
 * change to this session, else none, so an unprotected call is sent exactly as
 * before (R10).
 */
export function protectedConfirmArg(sessionId: string): [] | [string] {
  const running = activeProtectedConfirm(sessionId);
  return running === undefined ? [] : [running];
}

/** A session as the session query holds it: its flag, name and state. */
export function cachedProtectedSeat(
  queryClient: QueryClient,
  sessionId: string
):
  | {
      protectedSeat?: boolean | null;
      name: string;
      active?: boolean;
      launcherKind?: string | null;
      /** A seat of another node: the hub adds its node to the record. */
      remote?: boolean;
    }
  | undefined {
  const session = queryClient.getQueryData<{
    session?: Parameters<typeof getSessionTitle>[0] & {
      protectedSeat?: boolean | null;
      active?: boolean;
      metadata?: { launcherKind?: string | null } | null;
      nodeId?: unknown;
      nodeUrl?: unknown;
    };
  }>(queryKeys.session(sessionId))?.session;
  if (!session) return undefined;
  return {
    protectedSeat: session.protectedSeat,
    name: typeof session.id === "string" ? getSessionTitle(session) : "",
    active: session.active,
    launcherKind: session.metadata?.launcherKind,
    remote:
      typeof session.nodeId === "string" || typeof session.nodeUrl === "string",
  };
}

/**
 * #7405 PR-2 (R8, R9): a control's guard for one session. `run` is
 * {@link runProtectedChange} for this session; `busy` reads the in-flight mark,
 * so a second control stays disabled while a change is running.
 */
export function useProtectedSeatGuard(
  session: ProtectedSeatSubject | null | undefined,
  options?: Omit<ProtectedRunOptions, "value">
): {
  isProtected: boolean;
  busy: boolean;
  run: <T>(
    action: ProtectedSeatAction,
    call: (protectedConfirm?: string) => Promise<T>,
    runOptions?: ProtectedRunOptions
  ) => Promise<ProtectedRunResult<T>>;
} {
  const entries = useSyncExternalStore(
    subscribeActionPending,
    getActionPendingSnapshot,
    getActionPendingSnapshot
  );
  const id = session?.id;
  const busy = useMemo(
    () =>
      id !== undefined &&
      entries.some(e => e.sessionId === id && e.action === "protected-change"),
    [entries, id]
  );
  const isProtected = session ? isProtectedSeat(session) : false;
  const sessionName = options?.sessionName;
  const uncertain = options?.uncertain;
  const run = useCallback(
    <T>(
      action: ProtectedSeatAction,
      call: (protectedConfirm?: string) => Promise<T>,
      runOptions?: ProtectedRunOptions
    ): Promise<ProtectedRunResult<T>> =>
      id === undefined
        ? Promise.resolve({ sent: false })
        : runProtectedChange({ id, protectedSeat: isProtected }, action, call, {
            sessionName,
            uncertain,
            ...runOptions,
          }),
    [id, isProtected, sessionName, uncertain]
  );
  return { isProtected, busy, run };
}

/** Fix round 4: the clear's words while the held count is not known. */
export const HELD_COUNT_UNKNOWN_TEXT =
  "Held messages in its queue, if any, will then be sent.";

/** Fix round 4 (Q2): how long the clear's confirm waits for its count. */
export const HELD_COUNT_READ_LIMIT_MS = 3000;

/**
 * Fix round 4 (pin-z46jxcn9th): how many messages a protected seat's queue
 * holds now, read from the list the operator sees; null when the read fails
 * or has not answered within `limitMs` (a later answer is not read).
 */
export async function heldMessageCount(
  api: ApiClient,
  sessionId: string,
  limitMs: number = HELD_COUNT_READ_LIMIT_MS
): Promise<number | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>(resolve => {
    timer = setTimeout(() => resolve(null), limitMs);
  });
  const read = Promise.resolve()
    .then(() => api.getQueue(sessionId))
    .then(
      ({ messages }) =>
        messages.filter(
          m =>
            readProtectedSeatQueueHold((m as { held?: unknown }).held) !== null
        ).length,
      () => null
    );
  try {
    return await Promise.race([read, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** Fix round 4 (Q2): the seats whose flag change is being asked or sent. */
const flagChangesInFlight = new Set<string>();

/**
 * The kebab entry (the session header's menu and the list card's, #4469
 * parity) that sets or clears the flag: a short label only; it asks through
 * the store (action "set-flag"), whose dialog carries the guard sentence
 * (R15), then sends the flag with the confirm and refreshes the session the
 * way the other actions do. A Cancel sends nothing. One change of a seat's
 * flag at a time: a tap while its confirm is open or its change is being sent
 * does nothing (fix round 4, Q2).
 */
export function useProtectedSeatToggle(
  api: ApiClient | null,
  session: { id: string; protectedSeat?: boolean | null },
  sessionName: string
): SessionKebabEntry {
  const queryClient = useQueryClient();
  const { showToast } = useToast();
  const isProtected = isProtectedSeat(session);
  const sessionId = session.id;
  const onSelect = useCallback((): void => {
    if (!api || flagChangesInFlight.has(sessionId)) return;
    flagChangesInFlight.add(sessionId);
    void (async () => {
      try {
        // Fix round 4: a clear lets the drain send the held messages. Its
        // confirm opens at once saying "if any"; the count fills in when the
        // queue read answers (HELD_COUNT_READ_LIMIT_MS at most).
        let promptId: number | undefined;
        const asked = requestProtectedSeatConfirm(
          {
            sessionId,
            sessionName,
            action: "set-flag",
            value: !isProtected,
            ...(isProtected ? { heldCount: "unknown" as const } : {}),
          },
          id => {
            promptId = id;
          }
        );
        if (isProtected) {
          void heldMessageCount(api, sessionId).then(count => {
            if (count !== null && promptId !== undefined) {
              updateProtectedSeatPrompt(promptId, { heldCount: count });
            }
          });
        }
        if (!(await asked)) return;
        try {
          await api.setProtectedSeat(sessionId, !isProtected, sessionId);
        } catch (err) {
          showToast(apiErrorMessage(err), { type: "error" });
          return;
        }
        void queryClient.invalidateQueries({
          queryKey: queryKeys.session(sessionId),
        });
        void queryClient.invalidateQueries({ queryKey: queryKeys.sessions });
        void queryClient.invalidateQueries({
          queryKey: queryKeys.federationAllSessions,
        });
      } finally {
        flagChangesInFlight.delete(sessionId);
      }
    })();
  }, [api, isProtected, queryClient, sessionId, sessionName, showToast]);
  return {
    key: "protected-seat",
    label: isProtected ? "Remove protection" : "Protect this session",
    // #8127: the lock shows the state the entry leads to, as the mute entry's
    // bell does.
    icon: createElement(isProtected ? LockOpenIcon : LockIcon, {
      className: "h-4 w-4",
    }),
    onSelect,
    disabled: !api,
  };
}
