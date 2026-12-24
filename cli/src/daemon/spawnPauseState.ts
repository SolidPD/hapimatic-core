// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Daemon-global spawn-quiesce flag (issue #1774, Sub E of epic #1769, Task 10 /
 * R9 / KD-2).
 *
 * The self-update flow (running in the SERVER process) POSTs
 * `/spawn-paused {paused:true}` to this daemon's control server right before an
 * npm command replaces a harness's files (#6553, D4: not for `claude install`,
 * which moves one link), and `{paused:false}` in its `finally`. While paused, the
 * spawn gate (`sessionSpawner.ts`) rejects new spawns with `code:"spawn_paused"`,
 * and the capacity answer (`run.ts` `capacityProbe`) says no, so an account
 * switch or a sign-in renewal waits BEFORE it ends a session.
 *
 * A pause ends by itself after {@link SPAWN_PAUSE_MAX_MS} (#6553, F6): a hub that
 * dies during the install never sends `{paused:false}`.
 *
 * INERT BY DEFAULT: `pausedAt` starts `null`, so the gate's pause branch is never
 * taken unless an update actively pauses — behavior on the hot spawn path is
 * byte-identical to pre-#1774. Module-scope singleton (the daemon is ONE process;
 * the control server and the spawn gate share this import) — mirrors the existing
 * module-scope spawn rate-limit state in `sessionSpawner.ts`.
 */

/** The longest a pause lasts. A fixed number, because the daemon does not know
 *  the hub's limit for an install (5 min by default). */
export const SPAWN_PAUSE_MAX_MS = 10 * 60_000;

/** When the pause was asked for, on the clock that never steps back
 *  (`performance.now()`); null: not paused. */
let pausedAt: number | null = null;

/** True iff spawning is currently quiesced (an npm update of a harness is
 *  running). Read by the spawn gate and the capacity answer. */
export function getSpawnPaused(): boolean {
  return pausedAt !== null && performance.now() - pausedAt < SPAWN_PAUSE_MAX_MS;
}

/** Set the spawn-quiesce flag. Called by the control server's `/spawn-paused`
 *  endpoint on behalf of the self-update flow. */
export function setSpawnPaused(next: boolean): void {
  pausedAt = next ? performance.now() : null;
}
