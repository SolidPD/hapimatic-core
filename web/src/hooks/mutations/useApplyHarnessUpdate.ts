// SPDX-License-Identifier: AGPL-3.0-only
import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { ApiClient } from "@/api/client";
import { queryKeys } from "@/lib/query-keys";
import type { HarnessApplyResponse } from "@/types/harnessUpdates";

/**
 * Apply-update / rollback mutations for the harness self-update panel (issue
 * #1774, Sub-Issue E of epic #1769).
 *
 * Both POST to the privileged, JWT-gated routes (`/api/harness/:id/update` +
 * `/rollback`) — the command is resolved SERVER-SIDE from the code-defined
 * registry and never travels on the wire (R11). The server has re-run detection
 * after every end, good or bad, so both invalidate the `harnessUpdates` status
 * query either way: a failed install can have changed what is installed and
 * where "Roll back" leads, and its message may say to go back (#6553). #6549 (XR-1 D4): both also invalidate the About query, whose
 * harness versions the server re-probes for the changed binary. Errors surface as thrown `ApiError` (the caller maps
 * `update_in_flight` / `version_mismatch` / `no_prior_version` / `exec_failed`
 * to a message); this hook does NOT swallow them.
 */
export function useUpdateHarness(api: ApiClient | null): {
  updateHarness: (input: {
    harnessId: string;
    version: string;
  }) => Promise<HarnessApplyResponse>;
  isPending: boolean;
} {
  const queryClient = useQueryClient();
  const mutation = useMutation({
    mutationFn: async (input: { harnessId: string; version: string }) => {
      if (!api) throw new Error("API unavailable");
      return await api.updateHarness(input.harnessId, input.version);
    },
    onSettled: () => {
      void queryClient.invalidateQueries({
        queryKey: queryKeys.harnessUpdates,
      });
      void queryClient.invalidateQueries({ queryKey: queryKeys.about });
    },
  });
  return { updateHarness: mutation.mutateAsync, isPending: mutation.isPending };
}

export function useRollbackHarness(api: ApiClient | null): {
  rollbackHarness: (input: {
    harnessId: string;
    version: string;
  }) => Promise<HarnessApplyResponse>;
  isPending: boolean;
} {
  const queryClient = useQueryClient();
  const mutation = useMutation({
    mutationFn: async (input: { harnessId: string; version: string }) => {
      if (!api) throw new Error("API unavailable");
      return await api.rollbackHarness(input.harnessId, input.version);
    },
    onSettled: () => {
      void queryClient.invalidateQueries({
        queryKey: queryKeys.harnessUpdates,
      });
      void queryClient.invalidateQueries({ queryKey: queryKeys.about });
    },
  });
  return {
    rollbackHarness: mutation.mutateAsync,
    isPending: mutation.isPending,
  };
}
