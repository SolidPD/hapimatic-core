// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Work on a one-time run that a failure of the database interrupted (#4067).
 * It is kept until it is done: every tick tries it again. In memory only,
 * because a restart looks for missed one-time runs itself.
 */
export class RetryQueue {
  private readonly owed = new Map<string, () => Promise<void>>();

  /**
   * Do `work` now. If it throws, `onError` hears of it and the next tick does
   * it again. Never rejects: it is called from a timer and at boot.
   */
  async attempt(
    key: string,
    work: () => Promise<void> | void,
    onError: (error: unknown) => void
  ): Promise<void> {
    this.owed.delete(key);
    try {
      await work();
    } catch (error) {
      this.owed.set(key, () => this.attempt(key, work, onError));
      try {
        onError(error);
      } catch {
        /* the work is owed all the same */
      }
    }
  }

  /** True while the work is still to be done (#7487: nobody else does it). */
  owes(key: string): boolean {
    return this.owed.has(key);
  }

  async retryAll(): Promise<void> {
    for (const retry of [...this.owed.values()]) await retry();
  }
}
