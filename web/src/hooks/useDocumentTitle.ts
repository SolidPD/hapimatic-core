// SPDX-License-Identifier: AGPL-3.0-only
import { useEffect } from "react";

export function useDocumentTitle(title: string) {
  useEffect(() => {
    const previousTitle = document.title;
    document.title = title;
    // Read back, because the browser makes one space of several.
    const ownTitle = document.title;

    return () => {
      // Only its own title: another component may have set a newer one (#7763).
      if (document.title === ownTitle) document.title = previousTitle;
    };
  }, [title]);
}
