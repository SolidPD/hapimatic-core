// SPDX-License-Identifier: AGPL-3.0-only
import { createHash, randomBytes } from "node:crypto";
import { parseAccessToken } from "../../utils/accessToken";

/**
 * Issue #4491: the single-use login-link store.
 *
 * A login link is `/api/auth/link#code=<code>`: a 256-bit base64url code that the
 * instance mints (`POST /cli/auth/login-link`) and the sign-in page redeems once
 * (`POST /api/auth/link`). This store holds the codes of ONE server process:
 *
 * - it keeps only `sha256(code)` as the key, never the code itself;
 * - `redeem` is synchronous (lookup and delete with no `await` between them), so
 *   two concurrent redeems of one code give exactly one hit;
 * - a hit is deleted at once, expired or not; nothing is ever extended;
 * - it has no timer: `mint` drops expired entries first (a lazy sweep, the
 *   server's timer convention in `server/CLAUDE.md`), and `redeem` deletes on hit,
 *   so memory is bounded by the caps;
 * - a cap that is full refuses the new code and never evicts a live one;
 * - a restart voids every code (the store is in memory only).
 *
 * Each minter class has its own sub-cap, so a looping minter cannot starve
 * another. Only `cli` exists today; a later minter (hp#3820, hp#6496) widens
 * {@link LoginLinkMinter} and adds its sub-cap here, in its own issue. A class
 * with no sub-cap entry is refused. The store takes no logger: nothing it does
 * may ever print a code or its digest.
 */

/** The minter classes this store accepts. */
export type LoginLinkMinter = "cli";

/** TTL when the minter names none (D-4491-2 A). */
export const LOGIN_LINK_TTL_DEFAULT_S = 600;
/** Shortest TTL a code is minted with (D-4491-2 A). */
export const LOGIN_LINK_TTL_MIN_S = 30;
/** Longest TTL a code is minted with (D-4491-2 A). */
export const LOGIN_LINK_TTL_MAX_S = 3600;
/** Most live codes the store holds, across every minter class. */
export const LOGIN_LINK_MAX_LIVE = 1000;
/** Most live codes per minter class (D-4491-6 A). */
export const LOGIN_LINK_MAX_LIVE_PER_MINTER: Readonly<
  Record<LoginLinkMinter, number>
> = Object.freeze({ cli: 500 });

/** A code is 32 random bytes in base64url: exactly 43 characters. */
const CODE_SHAPE = /^[A-Za-z0-9_-]{43}$/;

/** Clamp a requested TTL to the ruled range; `undefined` (or NaN) gives the default. */
export function clampTtlSeconds(v?: number): number {
  if (v === undefined || Number.isNaN(v)) return LOGIN_LINK_TTL_DEFAULT_S;
  const whole = Math.floor(v);
  return Math.min(LOGIN_LINK_TTL_MAX_S, Math.max(LOGIN_LINK_TTL_MIN_S, whole));
}

export type LoginLinkMintInput = {
  namespace: string;
  minter: LoginLinkMinter;
  ttlSeconds?: number;
};

export type LoginLinkMinted = {
  /** The code. Returned once to the minter; never stored. */
  code: string;
  /** Epoch milliseconds at which the code stops redeeming. */
  expiresAt: number;
  /** The effective TTL, after the clamp. */
  ttlSeconds: number;
};

export type LoginLinkRedeemed = {
  namespace: string;
  minter: LoginLinkMinter;
};

export type LoginLinkStore = {
  /** Mint a code, or `null` when a cap is full, the class is unknown or the namespace is invalid. */
  mint(input: LoginLinkMintInput): LoginLinkMinted | null;
  /** Spend a code: the first redeem of a live code returns its binding; anything else `null`. */
  redeem(code: string): LoginLinkRedeemed | null;
  /** Delete a code if it exists; any input is accepted. */
  revoke(code: string): void;
  /** How many codes the store holds (expired ones included until swept). */
  size(): number;
};

type Entry = {
  namespace: string;
  minter: LoginLinkMinter;
  createdAt: number;
  expiresAt: number;
};

function digestOf(code: string): string {
  return createHash("sha256").update(code).digest("hex");
}

/**
 * A namespace is accepted only when it round-trips through `parseAccessToken`
 * (R15): the credential a redeem builds, `cliApiToken + ":" + namespace`, must
 * parse back to the same namespace.
 */
function namespaceRoundTrips(namespace: unknown): namespace is string {
  if (typeof namespace !== "string" || namespace.trim() === "") return false;
  return parseAccessToken("x:" + namespace)?.namespace === namespace;
}

export function createLoginLinkStore(opts?: {
  now?: () => number;
  maxLive?: number;
  maxLivePerMinter?: Partial<Record<LoginLinkMinter, number>>;
}): LoginLinkStore {
  const now = opts?.now ?? Date.now;
  const maxLive = opts?.maxLive ?? LOGIN_LINK_MAX_LIVE;
  const perMinter: Record<string, number> = {
    ...LOGIN_LINK_MAX_LIVE_PER_MINTER,
    ...opts?.maxLivePerMinter,
  };
  // Keyed by sha256(code); the code itself is never kept.
  const entries = new Map<string, Entry>();

  function sweepExpired(at: number): void {
    for (const [key, entry] of entries) {
      if (at >= entry.expiresAt) entries.delete(key);
    }
  }

  function liveFor(minter: LoginLinkMinter): number {
    let count = 0;
    for (const entry of entries.values()) {
      if (entry.minter === minter) count += 1;
    }
    return count;
  }

  return {
    mint({ namespace, minter, ttlSeconds }) {
      const at = now();
      sweepExpired(at);
      // A class with no sub-cap entry (a cast or a future minter not yet added)
      // is refused. An inherited name such as `toString` reads a function, not a
      // number, so it is refused too.
      const cap: unknown = perMinter[minter];
      if (typeof cap !== "number") return null;
      if (!namespaceRoundTrips(namespace)) return null;
      if (entries.size >= maxLive) return null;
      if (liveFor(minter) >= cap) return null;

      const effective = clampTtlSeconds(ttlSeconds);
      const code = randomBytes(32).toString("base64url");
      const expiresAt = at + effective * 1000;
      entries.set(digestOf(code), {
        namespace,
        minter,
        createdAt: at,
        expiresAt,
      });
      return { code, expiresAt, ttlSeconds: effective };
    },

    // Synchronous on purpose: no `await` may come between the lookup and the
    // delete, or two concurrent redeems both see the entry (#4491 premise F3).
    redeem(code) {
      if (typeof code !== "string" || !CODE_SHAPE.test(code)) return null;
      const key = digestOf(code);
      const entry = entries.get(key);
      if (!entry) return null;
      entries.delete(key);
      if (now() >= entry.expiresAt) return null;
      return { namespace: entry.namespace, minter: entry.minter };
    },

    revoke(code) {
      if (typeof code !== "string") return;
      entries.delete(digestOf(code));
    },

    size() {
      return entries.size;
    },
  };
}
