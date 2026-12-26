// SPDX-License-Identifier: AGPL-3.0-only
import { useEffect, useRef, useState } from "react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { useIPadMultitasking } from "@/hooks/useIPadMultitasking";
import {
  BACKUP_PROMPT_OPEN_EVENT,
  ONBOARDING_OPEN_EVENT,
} from "@/hooks/useOnboardingState";
import { getStorageKey } from "@/lib/storage-keys";

const MARK = getStorageKey("hapi:olderIconNoticeClosed:v1");
const PROMPTS = [ONBOARDING_OPEN_EVENT, BACKUP_PROMPT_OPEN_EVENT];
const SIDEWAYS = "(orientation: landscape) and (max-height: 500px)";
/** An open dialog, menu or hint, a field in use, voice input at work, a row being carried. */
const BUSY =
  '[role="dialog"], [role="alertdialog"], [role="menu"], [data-session-timer-menu], .fixed.inset-0, input:focus, textarea:focus, select:focus, [contenteditable]:focus, [aria-label="Stop voice input"], [aria-label$="voice input"] .animate-spin, [role="tooltip"], [aria-roledescription="sortable"][aria-pressed="true"]';

/** The ruled words, before and after the address (#7379). */
const BEFORE =
  "The empty band at the top is there because this icon is older than an update to Hapimatic. A new icon does not have it.\n\nFirst send what you have typed: unsent words can be lost with the icon.\n\n1. Open ";
const AFTER =
  " in Safari.\n2. On the Home Screen, touch and hold this icon and delete it.\n3. In Safari, tap Share, then Add to Home Screen.\n\nThe new icon asks you to sign in. You may have to allow notifications again.";

/** Closed in this page load: the mark for a device whose store cannot be written. */
let closedThisLoad = false;

/** Test-only: forget that the notice was closed in this page load. */
export function __resetOlderIconNoticeForTests(): void {
  closedThisLoad = false;
}

/** Each store in its own try: either one can be full or blocked. */
function someStore(ask: (store: Storage) => boolean): boolean {
  return (["localStorage", "sessionStorage"] as const).some(name => {
    try {
      return ask(window[name]);
    } catch {
      return false;
    }
  });
}

const wasClosed = () =>
  closedThisLoad || someStore(store => store.getItem(MARK) !== null);

/** The offset that moves an older icon's title bar down (index.css), not a copy of its rule. */
function isOlderHomeScreenIcon(): boolean {
  const style = getComputedStyle(document.documentElement);
  return parseFloat(style.getPropertyValue("--ios-top-blur-extra")) > 0;
}

/**
 * Tells the user once that this Home Screen icon is older than the top-edge blur
 * fix (#7261), and how to get the space above the title bar back (#7379). iOS can
 * report a wrong inset for a moment (loading, turning, resizing), so three equal
 * readings, a second apart, decide. It waits for everything `BUSY` names and while
 * the app is hidden, and steps aside, unmarked, for the two first-run prompts.
 */
export function OlderIconNotice() {
  const smallerWindow = useIPadMultitasking();
  const [open, setOpen] = useState(false);
  const openedAt = useRef(Infinity);

  useEffect(() => {
    if (open) {
      openedAt.current = performance.now();
      const stepAside = () => setOpen(false);
      PROMPTS.forEach(e => window.addEventListener(e, stepAside));
      return () =>
        PROMPTS.forEach(e => window.removeEventListener(e, stepAside));
    }
    // Without the class (index.html) the offset is always 0: no timer needed.
    const { classList } = document.documentElement;
    if (!classList.contains("ios-top-edge-blur") || smallerWindow) return;
    if (wasClosed()) return;
    let steady = 0;
    let last: boolean | null = null;
    const timer = setInterval(() => {
      const older = isOlderHomeScreenIcon();
      const wait =
        document.hidden ||
        window.matchMedia(SIDEWAYS).matches ||
        !!document.querySelector(BUSY);
      steady = wait ? 0 : older === last ? steady + 1 : 1;
      last = older;
      if (steady < 3) return;
      clearInterval(timer);
      // Asked again: a second window of this icon can have closed it meanwhile.
      setOpen(older && !wasClosed());
    }, 1000);
    return () => clearInterval(timer);
  }, [open, smallerWindow]);

  const close = () => {
    // It comes only once: a tap or a key on its way to the page must not close it.
    if (performance.now() - openedAt.current < 700) return;
    closedThisLoad = true;
    someStore(s => (s.setItem(MARK, "1"), false));
    setOpen(false);
  };

  return (
    <Dialog open={open} onOpenChange={next => !next && close()}>
      {/* A tap beside it does not close it, for the same reason as in close(). */}
      <DialogContent
        className="max-h-[85dvh] max-w-sm overflow-y-auto"
        onInteractOutside={event => event.preventDefault()}
      >
        <DialogTitle>Add this icon again</DialogTitle>
        <DialogDescription className="mt-3 whitespace-pre-line break-words">
          {BEFORE}
          <span className="block select-all">{window.location.origin}</span>
          {AFTER}
        </DialogDescription>
        <div className="mt-4 flex justify-end">
          <Button variant="accent" onClick={close}>
            OK
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
