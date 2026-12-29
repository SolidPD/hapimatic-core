// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Notices a stream that is dead but not closed (#8216): the hub writes a
 * heartbeat every 30 s, and no read fails when the network drops a connection
 * without a word. The link between two hubs has the same watch (#5217).
 */

/** Three heartbeats, the look at the end included. */
export const STREAM_QUIET_MS = 90_000;
/** The longest wait when streams bring nothing again and again. */
const STREAM_QUIET_MAX_MS = 360_000;
/** So long the page looks for a byte before it ends the stream. */
export const LOOK_MS = 5_000;
/** After a sleep or an "online", bytes of the first second only waited: no proof. */
const OLD_BYTES_MS = 1_000;
/** A hidden tab's timers run once a minute; what is later than that slept. */
const SLEPT_MS = 60_000;
/** Bytes for this long, without a gap as long, are a stream that flows. */
const FLOW_MS = 60_000;

type Reason = "silence" | "online" | "sleep";

export function createStreamWatch() {
  let quietMs = STREAM_QUIET_MS;
  let onDead: (() => void) | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let look: { why: Reason; at: number; deaf: boolean } | null = null;
  // By the wall clock, because a phone's timers can stand still in its sleep.
  let lastByteAt = 0;
  let flowSince = 0;

  const after = (ms: number, then: () => void) => {
    clearTimeout(timer);
    timer = setTimeout(then, ms);
  };
  const stop = () => {
    clearTimeout(timer);
    onDead = look = null;
  };
  const end = () => {
    // Only streams that bring nothing in a page that is awake count: a proxy
    // that holds bytes back must not make a loop of connections.
    if (look?.why === "silence") {
      quietMs = Math.min(quietMs * 2, STREAM_QUIET_MAX_MS);
    }
    const dead = onDead;
    stop();
    dead?.();
  };
  const stoodStill = () => Date.now() - lastByteAt > quietMs + SLEPT_MS;
  const begin = (why: Reason) => {
    const mine = { why, at: Date.now(), deaf: why !== "silence" };
    look = mine;
    if (!mine.deaf) return after(LOOK_MS, end);
    after(OLD_BYTES_MS, () => {
      mine.deaf = false;
      after(LOOK_MS - OLD_BYTES_MS, end);
    });
  };
  const rest = () => {
    look = null;
    lastByteAt = Date.now();
    // A timer that comes late is no proof of silence, so it only looks.
    after(quietMs - LOOK_MS, () => begin(stoodStill() ? "sleep" : "silence"));
  };

  return {
    /** Watches a new attempt, from before its first byte. */
    start(dead: () => void) {
      onDead = dead;
      flowSince = Date.now();
      rest();
    },
    bytes() {
      if (!onDead) return;
      const now = Date.now();
      const running = look && now - look.at <= LOOK_MS + SLEPT_MS;
      if (stoodStill() && !running) begin("sleep");
      if (look?.deaf) return;
      if (now - lastByteAt >= FLOW_MS) flowSince = now;
      else if (now - flowSince >= FLOW_MS) quietMs = STREAM_QUIET_MS;
      const found = look !== null;
      rest();
      if (found) window.dispatchEvent(new CustomEvent("hapi:sseAlive"));
    },
    /**
     * The browser says "online": is this stream still good? A look for silence
     * gives way here and in `wake`, because in it a byte that waited counts.
     */
    look() {
      if (onDead && (!look || look.why === "silence")) begin("online");
    },
    /** The page is visible again. */
    wake() {
      if (!onDead || Date.now() - lastByteAt < STREAM_QUIET_MS) return;
      if (look && look.why !== "silence") look.why = "sleep";
      else begin("sleep");
    },
    stop,
  };
}
