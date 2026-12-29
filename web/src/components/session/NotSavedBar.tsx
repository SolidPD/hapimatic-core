// SPDX-License-Identifier: AGPL-3.0-only
import { type InfiniteData, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useRef, useState } from "react";
import type { ApiClient } from "@/api/client";
import { upsertMessagesInCache } from "@/lib/messages";
import { onMissedEvents } from "@/lib/missedEvents";
import { queryKeys } from "@/lib/query-keys";
import type { MessagesResponse, Session } from "@/types/api";
import { formatMessageTimestamp } from "@/utils/formatMessageTimestamp";

/**
 * The pages of a chat that are loaded anew when it is opened again: the last look
 * found messages missing (`gap`), or could not know. They stand here until such a
 * load has landed. A mark made earlier would not do: an older page or the app's
 * own answer that lands later makes them fresh, and in an open chat a card that
 * reads the messages itself would load them at once.
 */
const lacking = new WeakMap<object, { gap: boolean }>();

/**
 * One line under the header while messages of this chat wait in the hub's
 * memory, because its database takes none (#8019). It names no writer: words
 * typed in the terminal wait there too.
 *
 * It goes only at an explicit `null`. An answer without the field means "not
 * known" (the session's machine could not be asked), so what stood last stays;
 * an older hub never sends the field, and there no line comes.
 *
 * It also reads the newest messages when the wait ends and at each connection:
 * a late message finds its old place and moves the later ones, which no page is
 * told, and a page that slept asks only for what is newer than it knows. What it
 * reads is added. It takes no message off the page; where one still is missing it
 * says so, and opening the chat again loads it anew.
 */
export function NotSavedBar(props: {
  api: Pick<ApiClient, "getMessages">;
  session: Pick<Session, "id" | "messagesNotSaved">;
  /** One line at the most, beside the bar of a chat that is not loaded (#8140). */
  truncate?: boolean;
}) {
  const { api } = props;
  const { id, messagesNotSaved: told } = props.session;
  const [last, setLast] = useState({ id, field: told ?? null, gap: false });
  const same = last.id === id;
  const field = told !== undefined ? told : same ? last.field : null;
  const gap = same && last.gap;
  if (!same || last.field !== field) setLast({ id, field, gap });

  const queryClient = useQueryClient();
  const asks = useRef({ made: 0, joined: 0 });
  const again = useRef<ReturnType<typeof setTimeout>>(undefined);
  const fetchAgain = useCallback(() => {
    const queryKey = queryKeys.messages(id);
    const mine = ++asks.current.made;
    // Most wakes missed little: 20 rows first, and 200 only where those do not fit.
    const read = async (limit: number): Promise<void> => {
      const ask = { limit, beforeSeq: null };
      const { messages } = await api.getMessages(id, ask);
      const query = queryClient
        .getQueryCache()
        .find<InfiniteData<MessagesResponse>>({ queryKey });
      const data = query?.state.data;
      if (!data && query?.state.fetchStatus === "fetching") {
        await query.promise; // The first page is still on its way.
        return read(limit);
      }
      if (!data || mine < asks.current.joined) return;
      const loaded = new Map(
        data.pages.flatMap(p => p.messages).map(m => [m.id, m])
      );
      // "Load older" brings what has a number below `start`, and nothing above it.
      const start = data.pages.at(-1)!.page.nextBeforeSeq ?? 1;
      const rows = messages.filter(m => m.seq! >= start);
      const from = rows[0];
      if (!from) return;
      const added = new Set(rows.map(m => m.id));
      const below = [...loaded.values()].filter(
        ({ id, seq }) => !added.has(id) && seq! >= start && seq! < from.seq!
      );
      // The hub numbers without a hole, and a number on the page is never too high,
      // so as many messages as numbers mean that none is missing.
      const whole = below.length === from.seq! - start;
      // A late one from below `start` came live, maybe after the hub had read: then it
      // pushed one over the border of "Load older", and the rows cannot show it.
      const late = [...loaded.values()].some(m => m.seq && m.seq < start);
      const tell = (gap: boolean) => {
        if (mine < asks.current.joined) return;
        if (gap || late) lacking.set(query, { gap });
        else lacking.delete(query);
        setLast(now => (now.id === id ? { ...now, gap } : now));
      };
      // Two with one number: a late one moved those above it. 200 rows put more right.
      const tied = new Set(below.map(m => m.seq)).size < below.length;
      if (limit < 200 && (!whole || tied))
        return read(200).catch(error => {
          tell(!whole);
          throw error;
        });
      asks.current.joined = mine;
      // An older page keeps no older copy of a row that is added: it would win.
      const pages = data.pages.map(p => ({
        ...p,
        messages: p.messages.filter(m => !added.has(m.id)),
      }));
      queryClient.setQueryData(
        queryKey,
        upsertMessagesInCache({ ...data, pages }, rows)
      );
      tell(!whole);
    };
    // #8215: a read that fails is tried again, as #8126 does it at the connection.
    const attempt = (tries: number): void =>
      void read(20).catch(() => {
        if (tries === 8 || mine !== asks.current.made) return;
        const wait = Math.min(1_000 * 2 ** tries, 30_000);
        again.current = setTimeout(() => attempt(tries + 1), wait);
      });
    clearTimeout(again.current);
    attempt(0);
  }, [api, queryClient, id]);
  useEffect(() => {
    const counts = asks.current;
    return () => {
      clearTimeout(again.current); // One bar serves all chats: this one is left.
      counts.made++;
    };
  }, [id]);
  useEffect(() => {
    const queryKey = queryKeys.messages(id);
    const query = queryClient.getQueryCache().find({ queryKey });
    const noted = query && lacking.get(query);
    if (!noted) return;
    void queryClient.refetchQueries({ queryKey }).then(() => {
      const { status, fetchStatus, fetchMeta } = query.state;
      const landed =
        status === "success" && fetchStatus === "idle" && !fetchMeta?.fetchMore;
      const known = lacking.get(query); // A look may have told anew meanwhile.
      if (landed && known === noted) lacking.delete(query);
      if (!landed && known?.gap)
        setLast(now => (now.id === id ? { ...now, gap: true } : now));
    });
  }, [queryClient, id]);
  useEffect(() => onMissedEvents(id, fetchAgain), [id, fetchAgain]);
  const waits = field !== null;
  const before = useRef({ id, waits });
  useEffect(() => {
    const ended = before.current.id === id && before.current.waits && !waits;
    before.current = { id, waits };
    if (ended) fetchAgain();
  }, [id, waits, fetchAgain]);

  if (!field && !gap) return null;
  const since = field && formatMessageTimestamp(new Date(field.since));
  const waiting =
    field &&
    (field.diskFull
      ? `The disk of the machine that keeps this chat is full. Not everything written here since ${since} is saved or shown. It comes when there is room, unless Hapimatic restarts first.`
      : `Not everything written in this chat since ${since} is saved or shown here. What still waits is lost if Hapimatic restarts.`);
  const missing =
    gap &&
    "Some saved messages may be missing here. Leave this chat and open it again to see them.";
  return (
    <div
      role="status"
      data-testid="not-saved-bar"
      className={`mx-auto w-full max-w-content bg-[var(--app-badge-error-bg)] px-3 py-1 text-center text-xs font-semibold text-[var(--app-badge-error-text)] ${props.truncate ? "truncate" : ""}`}
    >
      {[waiting, missing].filter(Boolean).join(" ")}
    </div>
  );
}
