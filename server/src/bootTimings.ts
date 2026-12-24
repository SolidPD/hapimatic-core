// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Where the hub's start spends its time (issue #4213).
 *
 * Each `mark` ends the step that began at the mark before it, so the steps lie
 * end to end and no part of the start goes unnamed. `line()` is the one log line
 * per start. A slow step is also logged as it ends, because a start that is cut
 * off (the updater gives a hub 300 s) never reaches that line. Names and
 * milliseconds only.
 */

/** A step at or above this many milliseconds gets a line of its own. */
export const SLOW_BOOT_STEP_MS = 5_000;

export class BootTimings {
  private readonly now: () => number;
  private readonly log: (line: string) => void;
  private readonly startedAt: number;
  private lastMarkAt: number;
  private readonly steps: Array<{ name: string; ms: number }> = [];

  constructor(
    options: { now?: () => number; log?: (line: string) => void } = {}
  ) {
    this.now = options.now ?? (() => performance.now());
    this.log = options.log ?? (line => console.log(line));
    this.startedAt = this.now();
    this.lastMarkAt = this.startedAt;
  }

  /** Ends the step that began at the previous mark, and names it. */
  mark(name: string): void {
    const at = this.now();
    const ms = at - this.lastMarkAt;
    this.lastMarkAt = at;
    this.steps.push({ name, ms });
    if (ms >= SLOW_BOOT_STEP_MS) {
      this.log(
        `[boot] slow step: ${name}=${Math.round(ms)}ms` +
          ` (${Math.round(at - this.startedAt)}ms since the start)`
      );
    }
  }

  /** `[boot] total=<ms>ms <step>=<ms>ms …`, in the order the steps ran. */
  line(): string {
    const total = Math.round(this.lastMarkAt - this.startedAt);
    const steps = this.steps.map(s => `${s.name}=${Math.round(s.ms)}ms`);
    return [`[boot] total=${total}ms`, ...steps].join(" ");
  }
}
