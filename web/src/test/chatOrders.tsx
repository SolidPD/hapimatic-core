// SPDX-License-Identifier: AGPL-3.0-only
/**
 * #8019: made-up orders of what can happen to an open chat, played on the real
 * `useMessages` against a made hub. A seed gives the same order each time.
 */
import {
  type InfiniteData,
  QueryClient,
  QueryClientProvider,
} from "@tanstack/react-query";
import { act, render } from "@testing-library/react";
import type { ComponentType } from "react";
import type { ApiClient } from "@/api/client";
import { useMessages } from "@/hooks/queries/useMessages";
import { upsertMessagesInCache } from "@/lib/messages";
import { queryKeys } from "@/lib/query-keys";
import { getLastSeenSeq, updateLastSeenSeq } from "@/lib/seq-tracker";
import type { DecryptedMessage, MessagesResponse, Session } from "@/types/api";

type Op = { k: string; n: number; u: number; v: number };
type Row = { id: string; seq: number; createdAt: number };
type Bar = ComponentType<{
  api: Pick<ApiClient, "getMessages">;
  session: Pick<Session, "id" | "messagesNotSaved">;
}>;

function random(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), a | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** How long the chat is at first, and what happens then, step by step. */
export function makeOrder(seed: number): { first: number; ops: Op[] } {
  const r = random(seed * 7919 + 17);
  const pick = <T,>(xs: T[]): T => xs[Math.floor(r() * xs.length)]!;
  const kind = pick(["healthy", "healthy", "late", "late", "late", "fails"]);
  const first = pick([0, 3, 30, 49, 50, 51, 60, 120, 249, 260, 300, 420, 700]);
  const big = [
    1, 1, 2, 3, 5, 12, 40, 70, 120, 149, 150, 151, 198, 199, 200, 201, 205, 260,
    450,
  ];
  const ops: Op[] = [];
  const add = (k: string, n = 1, u = 0, v = 0) => ops.push({ k, n, u, v });
  let asleep = false;
  for (let left = 5 + Math.floor(r() * 26); left > 0; left--) {
    const [u, v, x] = [r(), r(), r()];
    if (x < 0.2) add("live", pick(big));
    else if (x < 0.32) {
      add(asleep ? "on" : "off");
      asleep = !asleep;
    } else if (x < 0.36) add("on");
    else if (x < 0.46) add("older");
    else if (x < 0.56) add("serve", 1, u);
    else if (x < 0.68) add("land", 1, u);
    else if (x < 0.76) add("drain");
    else if (x < 0.8) add("read", 1, u);
    else if (x < 0.82) add(r() < 0.5 ? "away" : "back");
    else if (kind === "healthy") add("live", 1 + Math.floor(u * 4));
    else if (kind === "fails" && x < 0.88)
      add(r() < 0.6 ? "failbar" : "fail", 1, u);
    else if (x < 0.9) add("wait", pick([1, 1, 2, 3, 8, 30]));
    else if (x < 0.92) add("show");
    else if (x < 0.96) add("stored", pick([1, 2, 5, 40]), u, v);
    else add("late", pick([1, 1, 2, 3]), u, v);
  }
  if (kind !== "healthy" && r() < 0.7) add("stored", 1000);
  return { first, ops };
}

/** Numbers its rows as `addMessage` in server/src/store/messages.ts does. */
class Hub {
  rows: Row[] = [];
  now = 1_700_000_000_000;
  add(id: string, writtenAt = this.now): Row {
    const last = this.rows.findLastIndex(row => row.createdAt <= writtenAt);
    const at = writtenAt < this.now ? last + 1 : this.rows.length;
    this.rows.splice(at, 0, { id, seq: 0, createdAt: writtenAt });
    this.rows = this.rows.map((row, i) => ({ ...row, seq: i + 1 }));
    return this.rows[at]!;
  }
  page(limit: number, beforeSeq: number | null): MessagesResponse {
    const before = this.rows.filter(m => m.seq < (beforeSeq ?? Infinity));
    const messages = before.slice(-limit);
    const nextBeforeSeq = messages[0]?.seq ?? null;
    const hasMore = (nextBeforeSeq ?? 1) > 1;
    const page = { limit, beforeSeq, nextBeforeSeq, hasMore };
    return { messages: messages.map(toMessage), page };
  }
}
const toMessage = (row: Row) =>
  ({
    ...row,
    localId: null,
    content: { role: "agent", content: row.id },
  }) as unknown as DecryptedMessage;

type Ask = {
  tag: "bar" | "first" | "older" | "missed";
  read: () => { messages: DecryptedMessage[] };
  /** The answer, and what the hub held when it was read. */
  served?: { answer: { messages: DecryptedMessage[] }; held: Row[] };
  done: (answer: never) => void;
  fail: (error: Error) => void;
};

/** One look of the bar, or the page at rest after its last good connection. */
export type Look = {
  /** Messages that left the page with it. */
  left: string[];
  /** What would be missing if what was read were only added. */
  reason: string[];
  /** Messages of the hub that neither the page has nor "Load older" would bring. */
  missing: string[];
  /** Whether a line says that some may be missing. */
  said: boolean;
};
export type Played = {
  looks: Look[];
  /** What the hub holds, in its order. */
  held: string[];
  /** What the page shows at rest, and after one more connection. */
  shown: string[];
  shownLater: string[];
};

let chats = 0;
const tick = () => new Promise<void>(done => setTimeout(done, 0));

/** Plays the order with this bar over the chat, or with none, as before #8019. */
export async function playOrder(
  { first, ops }: ReturnType<typeof makeOrder>,
  Bar: Bar | null
): Promise<Played> {
  const id = `order-${++chats}`;
  const queryKey = queryKeys.messages(id);
  const hub = new Hub();
  let written = 0;
  const later = () => (hub.now += 1 + (written % 3));
  for (let i = 0; i < first; i++) {
    later();
    hub.add(`m${written++}`);
  }

  const asks: Ask[] = [];
  const ask = (tag: Ask["tag"], read: Ask["read"]) =>
    new Promise<never>((done, fail) => asks.push({ tag, read, done, fail }));
  const api = {
    getMessages: (sid: string, to: { limit: number; beforeSeq?: number }) =>
      sid !== id
        ? Promise.resolve(new Hub().page(50, null))
        : ask(to.beforeSeq ? "older" : to.limit === 50 ? "first" : "bar", () =>
            hub.page(to.limit, to.beforeSeq ?? null)
          ),
    getMessagesAfter: (seq: number) =>
      ask("missed", () => ({
        messages: hub.rows.slice(seq, seq + 200).map(toMessage),
      })) as Promise<{ messages: DecryptedMessage[] }>,
  };

  const client = new QueryClient({
    defaultOptions: { queries: { staleTime: 5_000, retry: 1, retryDelay: 0 } },
  });
  const chat = { shown: [] as string[], older: async (): Promise<void> => {} };
  function Chat({ sid }: { sid: string }) {
    const { messages, loadMore } = useMessages(
      api as unknown as ApiClient,
      sid
    );
    chat.shown = messages.map(m => m.id);
    chat.older = async () => void (await loadMore());
    return null;
  }
  let open = id;
  let hubSays: Session["messagesNotSaved"] = null;
  let pageKnows: Session["messagesNotSaved"] = null;
  const ui = () => (
    <QueryClientProvider client={client}>
      {Bar && (
        <Bar
          api={api as unknown as ApiClient}
          session={{
            id: open,
            messagesNotSaved: open === id ? pageKnows : null,
          }}
        />
      )}
      <Chat sid={open} />
    </QueryClientProvider>
  );
  const view = render(ui());
  const settle = (rounds = 2) =>
    act(async () => {
      for (let i = 0; i < rounds; i++) await tick();
    });
  const show = async (sid = open) => {
    open = sid;
    view.rerender(ui());
    await settle();
  };

  const cached = () => {
    const pages =
      client.getQueryData<InfiniteData<MessagesResponse>>(queryKey)?.pages;
    return {
      ids: new Set(pages?.flatMap(p => p.messages.map(m => m.id))),
      next: pages?.at(-1)?.page.nextBeforeSeq ?? 1,
      writes: client.getQueryState(queryKey)?.dataUpdateCount,
    };
  };
  const looks: Look[] = [];
  const lacks = (held: Row[], next: number, ids: Set<string>) =>
    held.filter(m => m.seq >= next && !ids.has(m.id)).map(m => m.id);
  const look = (held: Row[], left: string[] = [], reason: string[] = []) => {
    const { ids, next } = cached();
    const said = view.container.textContent!.includes("may be missing");
    looks.push({ left, reason, missing: lacks(held, next, ids), said });
  };

  const serve = (a: Ask) => (a.served ??= { answer: a.read(), held: hub.rows });
  const land = async (a: Ask) => {
    const { answer, held } = serve(a);
    asks.splice(asks.indexOf(a), 1);
    const had = cached();
    a.done(answer as never);
    await settle();
    // Only the bar writes here, and only a chat that is open is looked at.
    const now = cached();
    if (a.tag !== "bar" || open !== id || now.writes === had.writes) return;
    const left = [...had.ids].filter(x => !now.ids.has(x));
    const added = new Set([...had.ids, ...answer.messages.map(m => m.id)]);
    look(held, left, lacks(held, had.next, added));
  };
  const fail = async (a: Ask | undefined) => {
    if (!a) return;
    asks.splice(asks.indexOf(a), 1);
    a.fail(new Error("no connection"));
    await settle();
  };
  const drain = async () => {
    do {
      if (asks[0]) await land(asks[0]);
      await settle(1);
    } while (asks.length > 0 || client.isFetching() > 0);
  };

  let connected = true;
  const publish = (row: Row) => {
    if (!connected) return;
    updateLastSeenSeq(id, row.seq);
    client.setQueryData<InfiniteData<MessagesResponse>>(queryKey, data =>
      upsertMessagesInCache(data, [toMessage(row)])
    );
    void client.invalidateQueries({ queryKey, refetchType: "none" });
  };
  /** As `handleSseConnect` in App.tsx does it. */
  const connect = async () => {
    connected = true;
    await act(async () => {
      window.dispatchEvent(new CustomEvent("hapi:sseConnected"));
      const seen = getLastSeenSeq(id);
      if (open === id && seen !== null)
        void api.getMessagesAfter(seen).then(
          ({ messages }) => {
            if (messages.length > 0)
              client.setQueryData<InfiniteData<MessagesResponse>>(
                queryKey,
                data => upsertMessagesInCache(data, messages)
              );
          },
          () => {}
        );
      if (open === id)
        void client.invalidateQueries({ queryKey, refetchType: "none" });
      await tick();
    });
    pageKnows = hubSays;
    await show();
  };

  const waiting: { id: string; at: number }[] = [];
  const steps: Record<string, (op: Op) => Promise<unknown> | void> = {
    live: async ({ n }) => {
      // The hub reads at once, only the way back is slow.
      if (n > 12) asks.forEach(serve);
      await act(async () => {
        for (let i = 0; i < n; i++) {
          later();
          publish(hub.add(`m${written++}`));
        }
      });
    },
    // Words that the database does not take, and that are stored late.
    wait: ({ n }) => {
      for (let i = 0; i < n; i++) {
        later();
        waiting.push({ id: `w${written++}`, at: hub.now });
      }
    },
    show: async () => {
      if (!waiting.length) return;
      hubSays = { since: 1, diskFull: true };
      if (connected) pageKnows ??= hubSays;
      await show();
    },
    stored: async ({ n, u, v }) => {
      await act(async () => {
        for (let i = 0; i < n && waiting.length; i++) {
          const at = u < 0.6 ? 0 : Math.floor(v * waiting.length);
          const [word] = waiting.splice(at, 1);
          hub.now += 1;
          publish(hub.add(word!.id, word!.at));
        }
      });
      if (waiting.length) return;
      hubSays = null;
      if (connected) pageKnows = null;
      await show();
    },
    // Late for a reason of its own (#952): it stands up to 420 places back.
    late: ({ n, u, v }) =>
      act(async () => {
        for (let i = 0; i < n && hub.rows.length; i++) {
          const depth = Math.min(hub.rows.length, 420);
          const back = Math.floor((i === 0 ? u : v) ** 2 * depth);
          const after = hub.rows[Math.max(0, hub.rows.length - 1 - back)]!;
          hub.now += 1;
          publish(hub.add(`b${written++}`, after.createdAt));
        }
      }),
    off: () => void (connected = false),
    on: () => connect(),
    older: () =>
      act(async () => {
        if (open === id) void chat.older();
        await tick();
      }),
    serve: ({ u }) => {
      const a = asks[Math.floor(u * asks.length)];
      if (a) serve(a);
    },
    land: async ({ u }) => {
      const a = asks[Math.floor(u * asks.length)];
      if (a) await land(a);
    },
    fail: ({ u }) => fail(asks[Math.floor(u * asks.length)]),
    failbar: () => fail(asks.find(a => a.tag === "bar")),
    drain,
    away: () => show(`${id}-other`),
    back: () => show(id),
    read: () => {},
  };

  await drain();
  for (const op of ops) await steps[op.k]!(op);
  await show(id);
  await drain();

  await connect();
  await drain();
  look(hub.rows);
  const shown = chat.shown;
  await connect();
  await drain();
  const held = hub.rows.map(m => m.id);
  view.unmount();
  client.clear();
  return { looks, held, shown, shownLater: chat.shown };
}
