// SPDX-License-Identifier: AGPL-3.0-only
import { useOnlineStatus } from "@/hooks/useOnlineStatus";

export function OfflineBanner() {
  const isOnline = useOnlineStatus();

  if (isOnline) {
    return null;
  }

  // R4 (#2779): pad past the iOS notch / Dynamic Island — see SyncingBanner.
  return (
    <div
      className="fixed top-0 inset-x-[var(--content-gutter)] bg-amber-500 text-white text-center py-2 text-sm font-medium z-50"
      style={{
        paddingTop:
          "max(0.5rem, var(--safe-top, env(safe-area-inset-top, 0px)))",
      }}
    >
      You're offline. Some features may be unavailable.
    </div>
  );
}
