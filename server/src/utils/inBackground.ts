// SPDX-License-Identifier: AGPL-3.0-only

/**
 * For work that nobody waits for (#7997). A promise that fails and that nobody
 * holds ends the hub's process, and with it every page's connection. So work
 * that is begun and left goes through here, unless it catches its own errors.
 *
 * It is one line and its place, never silence: nobody else hears of the failure.
 * No row in the error log: the database may be what failed.
 */
export function inBackground(what: string, work: Promise<unknown>): void {
  work.catch((error: unknown) => {
    const why = error instanceof Error ? error.message : String(error);
    // And where it was thrown: the frames alone, the message is said already.
    const { stack = "" } = Object(error) as Partial<Error>;
    const place = String(stack)
      .split("\n")
      .filter(line => /^\s+at /.test(line));
    console.error([`[hub] ${what} failed: ${why}`, ...place].join("\n"));
  });
}
