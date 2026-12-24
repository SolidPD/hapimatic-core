// SPDX-License-Identifier: AGPL-3.0-only
import { spyOn } from "bun:test";

/** What a far service does with a request it has read (#7646). */
export const FAR_ANSWERS = [
  "never",
  "late",
  "head 200",
  "head 500",
  "letters",
  "good",
] as const;
export type FarAnswer = (typeof FAR_ANSWERS)[number];

/**
 * A far service that stands still (#7646), as a server that really listens, so
 * that a limit ends a real connection:
 *  - `never`: takes the request and stays silent;
 *  - `late`: the good answer, after the shortened limit;
 *  - `head 200` / `head 500`: the head and one byte, and then nothing;
 *  - `letters`: a 200 head and then one letter after the other, without end.
 */
export function startFarStandIn(
  answer: FarAnswer,
  goodBody: unknown,
  onRequest?: (body: string) => void
): { url: string; stop(): void } {
  const good = (): Response => Response.json(goodBody);
  const letters = new Set<ReturnType<typeof setInterval>>();
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    maxRequestBodySize: 64 * 1024 * 1024,
    async fetch(req) {
      const body = await req.text().catch(() => "");
      onRequest?.(body);
      if (answer === "good") return good();
      if (answer === "never") return new Promise<Response>(() => {});
      if (answer === "late") return Bun.sleep(1_500).then(good);
      const encoder = new TextEncoder();
      const stalled = new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode("{"));
          if (answer !== "letters") return;
          letters.add(
            setInterval(() => controller.enqueue(encoder.encode("a")), 100)
          );
        },
        cancel() {
          for (const timer of letters) clearInterval(timer);
        },
      });
      return new Response(stalled, {
        status: answer === "head 500" ? 500 : 200,
      });
    },
  });
  return {
    url: `http://127.0.0.1:${server.port}`,
    stop() {
      for (const timer of letters) clearInterval(timer);
      void server.stop(true);
    },
  };
}

/**
 * The shortened limit for each answer: a head must come through on a busy
 * machine before the limit, and a good answer must never meet it.
 */
export function shortLimitMs(answer: FarAnswer): number {
  if (answer === "good") return 5_000;
  return answer === "never" || answer === "late" ? 500 : 1_000;
}

/** What the saved row says of the mail: null when it counts as sent (#5487: a 2xx head is enough). */
export function mailErrorFor(answer: FarAnswer, sender: string): string | null {
  if (answer === "never" || answer === "late") {
    return `${sender} threw: The operation timed out.`;
  }
  return answer === "head 500" ? `${sender} failed: HTTP 500` : null;
}

/**
 * Shorten every `AbortSignal.timeout` for one test and record the time each
 * caller asked for, so the real limit is checked and never waited for.
 */
export function shortenLimits(shorten: (ms: number) => number): {
  asked: number[];
  restore(): void;
} {
  const real = AbortSignal.timeout.bind(AbortSignal);
  const asked: number[] = [];
  const spy = spyOn(AbortSignal, "timeout").mockImplementation((ms: number) => {
    asked.push(ms);
    return real(shorten(ms));
  });
  return { asked, restore: () => spy.mockRestore() };
}

/** Send every global `fetch` to the stand-in, whatever address it names; the options stay. */
export function redirectFetch(url: string): { restore(): void } {
  const original = globalThis.fetch;
  globalThis.fetch = ((_input: string | URL | Request, init?: RequestInit) =>
    original(url, init)) as typeof fetch;
  return {
    restore() {
      globalThis.fetch = original;
    },
  };
}
