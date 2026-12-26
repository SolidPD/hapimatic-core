// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Issue #6646: the ONE parser of a git remote URL into a repository identity
 * (`owner/repo`). The CLI stamps `metadata.repoIdentity` with it when a session
 * registers (`cli/src/agent/sessionFactory.ts`), and the server resolves the
 * same identity for the Create page (`server/src/utils/repoIdentity.ts`). They
 * were two identical copies; one module keeps the key the Create page shows and
 * the key a session is inserted under from drifting apart, which matters now
 * that a project's billable switch is matched across nodes by that key.
 */

/**
 * How long `git remote get-url origin` may take, in both resolvers. The CLI
 * gave it 3 s and the server 10 s, so on a slow mount a session registered
 * under its path while the Create page showed its repository. 10 s is the
 * server's budget (a cold round-trip on a CIFS mount can take 6 s and more).
 */
export const GIT_REMOTE_TIMEOUT_MS = 10_000;

/** A readable host, with its port when it has one. */
const HOST_WITH_PORT = /^(?:[^\s:/?#@[\]\\]+|\[[0-9A-Fa-f:.]+\])(?::\d*)?$/;

/** A second host in the name: an address that git itself cannot read. */
const HOST_IN_NAME = /^[^/@]*@[^/:]*:/;

/**
 * Issue #7812: THE form of a repository link: the scheme, the host with its
 * port, and the repository's name, nothing else. Undefined when the text is no
 * web link or its host cannot be read. The text is cut and never built anew by a
 * URL parser, so a link that has the form comes back byte for byte (the record
 * keeper keeps a hash of it, `server/src/recordKeeper/config.ts`).
 */
export function cleanRepoLink(link: string): string | undefined {
  const parts = link.match(/^(https?:\/\/)([^/]+)(\/[^?#]*)?/);
  if (!parts) return undefined;
  const [, scheme, authority, path = ""] = parts;
  const host = authority
    .slice(authority.lastIndexOf("@") + 1)
    // Only a numeric host keeps its brackets in a web link.
    .replace(/^\[([^:\]]+(?::\d+)?)\]$/, "$1");
  return HOST_WITH_PORT.test(host) ? `${scheme}${host}${path}` : undefined;
}

/**
 * Parse a git remote URL (SSH `git@host:owner/repo(.git)` or HTTP(S)
 * `https://host/owner/repo(.git)`) into its `owner/repo` name and a browsable
 * URL in the form of `cleanRepoLink`. Returns null for any other shape (an
 * `ssh://` URL, a local path) and for a host that cannot be read.
 * The host is dropped from `name`.
 */
export function parseGitRemoteUrl(
  remoteUrl: string
): { name: string; url?: string } | null {
  const trimmed = remoteUrl.trim();
  const parts =
    // SSH format: git@github.com:owner/repo.git, git@[host:port]:owner/repo.git
    trimmed.match(/^git@(\[[^/\]@]+\]|[^:/]+):([^/]+)\/(.+?)(?:\.git)?$/) ??
    // HTTPS format: https://github.com/owner/repo.git
    trimmed.match(
      /^https?:\/\/([^/]+)\/([^/?#]+)\/([^?#]+?)(?:\.git)?(?:[?#].*)?$/
    );
  if (!parts) return null;
  const [, host, owner, repo] = parts;
  const name = `${owner}/${repo}`;
  const url = cleanRepoLink(`https://${host}/${name}`);
  return url === undefined || HOST_IN_NAME.test(name) ? null : { name, url };
}

/**
 * Issue #7812: a session's record (`metadata`) with its repository link in the
 * form of `cleanRepoLink`, for every place where a hub stores, reads or sends a
 * record that another program made: an older one kept more in it. The SAME value
 * comes back when nothing changes, and the input is never changed. A link whose
 * host cannot be read takes the repository's name with it, because both were cut
 * from one address: the session is then grouped by its folder.
 */
export function withCleanRepoLink<T>(metadata: T): T {
  const held = (metadata as { repoIdentity?: unknown } | null | undefined)
    ?.repoIdentity;
  if (typeof held !== "object" || held === null) return metadata;
  const { name, url } = held as { name?: unknown; url?: unknown };
  if (typeof url !== "string") return metadata;
  // Such an address in an older record: a host in the name, or in front of it.
  const unread =
    typeof name === "string" &&
    (HOST_IN_NAME.test(name) ||
      (url.endsWith(name) &&
        /^https?:\/\/[^/]+\/.*@/.test(url.slice(0, -name.length))));
  const link = unread ? undefined : cleanRepoLink(url);
  if (link === url) return metadata;
  const { repoIdentity: _, ...rest } = metadata as Record<string, unknown>;
  if (link === undefined) {
    // A host in brackets as an older program split it: host and name, no more.
    const split = /^https:\/\/\[[\w.-]*\/[\w.:]+\]:[^?#@]+$/;
    return split.test(url) ? metadata : (rest as T);
  }
  const cut = (text: string): string => {
    const head = text.split(/[?#]/, 1)[0];
    return head === text ? text : head.replace(/\.git$/, "");
  };
  const repoIdentity = {
    ...held,
    ...(typeof name === "string" ? { name: cut(name) } : {}),
    url: cut(url) === url ? link : link.replace(/\.git$/, ""),
  };
  return { ...rest, repoIdentity } as T;
}

/**
 * Issue #7812: the shape of a remote's address, in words, for a line or an
 * answer about an address without a repository link. Never the address.
 */
export function remoteAddressShape(remoteUrl: string): string {
  const trimmed = remoteUrl.trim();
  if (/^(?:[./~]|file:|[A-Za-z]:[\\/])/.test(trimmed)) {
    return "a path on this machine";
  }
  const scheme = trimmed.match(/^(https?|ssh):\/\/[^/]*?(:\d+)?(?:\/|$)/);
  if (scheme) return `${scheme[1]}${scheme[2] ? " with a port" : ""}`;
  return /^[^/:]+:(?!\/\/)/.test(trimmed) ? "ssh" : "another form";
}

/**
 * Issue #7812: a remote's address as it is handed out (the `git-remote-url`
 * routes and the session's own handler): the address as git keeps it, with host
 * and name only. An address that gives no repository link is answered with its
 * shape, which a page reads as "Not a GitHub repository", as it read the address.
 */
export function cleanRemoteAddress(remoteUrl: string): string {
  const trimmed = remoteUrl.trim();
  // Another machine can have answered with the shape already.
  if (/^(?:\(no repository link: [a-z ]+\))?$/.test(trimmed)) return trimmed;
  if (parseGitRemoteUrl(trimmed) === null) {
    return `(no repository link: ${remoteAddressShape(trimmed)})`;
  }
  return cleanRepoLink(trimmed) ?? trimmed.replace(/^git@[^:]*@/, "git@");
}
