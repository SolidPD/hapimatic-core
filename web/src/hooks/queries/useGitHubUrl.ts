// SPDX-License-Identifier: AGPL-3.0-only
import { parseGitRemoteUrl } from "@hapi/protocol";
import { useQuery } from "@tanstack/react-query";
import type { ApiClient } from "@/api/client";
import { queryKeys } from "@/lib/query-keys";

/**
 * The GitHub web URL of a git remote's address, or null for another host and for
 * an address that gives no link. Issue #7812: read by `parseGitRemoteUrl`, the
 * one reader of all repository links, so it holds the host and the name only.
 */
function parseGitRemoteToGitHubUrl(remoteUrl: string): string | null {
  const url = parseGitRemoteUrl(remoteUrl)?.url;
  return url?.startsWith("https://github.com/") ? url : null;
}

export function useGitHubUrl(
  api: ApiClient | null,
  sessionId: string | null,
  options?: { enabled?: boolean }
): {
  githubUrl: string | null;
  isLoading: boolean;
  error: string | null;
} {
  const resolvedSessionId = sessionId ?? "unknown";

  const query = useQuery({
    queryKey: queryKeys.gitRemoteUrl(resolvedSessionId),
    queryFn: async () => {
      if (!api || !sessionId) {
        throw new Error("Session unavailable");
      }

      const result = await api.getGitRemoteUrl(sessionId);
      if (!result.success) {
        return {
          githubUrl: null,
          error: result.error ?? "Git remote unavailable",
        };
      }

      const remoteUrl = result.stdout?.trim() ?? "";
      const githubUrl = parseGitRemoteToGitHubUrl(remoteUrl);

      if (!githubUrl && remoteUrl) {
        return { githubUrl: null, error: "Not a GitHub repository" };
      }

      return { githubUrl, error: null };
    },
    enabled: options?.enabled ?? Boolean(api && sessionId),
    staleTime: 5 * 60 * 1000, // Cache for 5 minutes - remote URLs don't change often
    refetchOnWindowFocus: false,
  });

  const queryError =
    query.error instanceof Error
      ? query.error.message
      : query.error
        ? "Git remote unavailable"
        : null;

  return {
    githubUrl: query.data?.githubUrl ?? null,
    isLoading: query.isLoading,
    error: queryError ?? query.data?.error ?? null,
  };
}
