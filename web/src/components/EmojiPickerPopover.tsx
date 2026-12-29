// SPDX-License-Identifier: AGPL-3.0-only
import {
  useState,
  useRef,
  useEffect,
  useCallback,
  type ReactElement,
} from "react";
import { Button } from "@/components/ui/button";
import { BareButton } from "@/components/ui/BareButton";
import { lazyWithPreload } from "@/lib/lazyWithPreload";

const PICKER_WIDTH = 300;
const PICKER_HEIGHT = 350;
// Height of the custom search-input row that sits above the picker/results.
const INPUT_HEIGHT = 40;
const GRID_HEIGHT = PICKER_HEIGHT - INPUT_HEIGHT;

/** The grid's footprint, shown while it loads or if its chunk cannot load. */
function EmptyGrid(): ReactElement {
  return (
    <div style={{ width: `${PICKER_WIDTH}px`, height: `${GRID_HEIGHT}px` }} />
  );
}

// #3098: the picker grid (emoji-picker-react + the emojilib search index) loads
// on demand; this trigger renders on every session row. Pressing or focusing
// the trigger preloads it, so the grid normally renders with the search input
// rather than after a loading box. If its chunk cannot load, the error stays
// out of the error boundary and the picker keeps its input and Remove button
// (main.tsx's vite:preloadError handler still reloads the app, see lib/partReload.ts).
const EmojiPickerBody = lazyWithPreload(
  () => import("@/components/EmojiPickerBody"),
  { fallback: <EmptyGrid />, onLoadError: EmptyGrid }
);
const preloadEmojiPickerBody = (): void => {
  EmojiPickerBody.preload().catch(() => {});
};

type EmojiPickerPopoverProps = {
  emoji: string | null | undefined;
  onEmojiSelect: (emoji: string | null) => void;
  disabled?: boolean;
};

/**
 * Track the visual viewport top position for keyboard-aware placement.
 * When the iOS keyboard opens, visualViewport.offsetTop shifts and
 * visualViewport.height shrinks. We use these to position the picker
 * within the visible area above the keyboard.
 */
function useVisualViewport() {
  const [vp, setVp] = useState({ top: 0, height: window.innerHeight });

  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv) return;

    const update = () => {
      setVp({ top: vv.offsetTop, height: vv.height });
    };

    update();
    vv.addEventListener("resize", update);
    vv.addEventListener("scroll", update);
    return () => {
      vv.removeEventListener("resize", update);
      vv.removeEventListener("scroll", update);
    };
  }, []);

  return vp;
}

export function EmojiPickerPopover({
  emoji,
  onEmojiSelect,
  disabled,
}: EmojiPickerPopoverProps) {
  const [isOpen, setIsOpen] = useState(false);
  const [search, setSearch] = useState("");
  const overlayRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const vp = useVisualViewport();

  // Close on escape
  useEffect(() => {
    if (!isOpen) return;
    function handleEscape(e: KeyboardEvent) {
      if (e.key === "Escape") {
        e.stopPropagation();
        setIsOpen(false);
      }
    }
    document.addEventListener("keydown", handleEscape);
    return () => document.removeEventListener("keydown", handleEscape);
  }, [isOpen]);

  // Close on outside click
  useEffect(() => {
    if (!isOpen) return;
    function handleClickOutside(e: MouseEvent) {
      if (
        overlayRef.current &&
        !overlayRef.current.contains(e.target as Node) &&
        triggerRef.current &&
        !triggerRef.current.contains(e.target as Node)
      ) {
        setIsOpen(false);
      }
    }
    document.addEventListener("mousedown", handleClickOutside);
    return () => document.removeEventListener("mousedown", handleClickOutside);
  }, [isOpen]);

  // Reset the search query whenever the picker closes, keyed on isOpen so that
  // EVERY close path (emoji selection, Escape, outside mousedown, backdrop
  // click) is covered by this single reset. The trigger component never
  // unmounts, so without this the next open would reappear on a stale results
  // grid with a populated search input (R8).
  useEffect(() => {
    if (!isOpen) setSearch("");
  }, [isOpen]);

  const handleSelect = useCallback(
    (emojiValue: string | null) => {
      onEmojiSelect(emojiValue);
      setIsOpen(false);
    },
    [onEmojiSelect]
  );

  // Position the picker centered horizontally in the visible viewport,
  // and vertically centered within the visible area (above the keyboard).
  // Min top offset accounts for iOS status bar + Hapimatic header (~90px).
  const minTop = vp.top + 90;
  const maxTop = vp.top + vp.height - PICKER_HEIGHT - 8;
  const centerTop = vp.top + (vp.height - PICKER_HEIGHT) / 2;
  const clampedTop = Math.max(minTop, Math.min(centerTop, maxTop));

  return (
    <>
      <BareButton
        ref={triggerRef}
        type="button"
        onPointerDown={preloadEmojiPickerBody}
        onFocus={preloadEmojiPickerBody}
        onClick={e => {
          e.stopPropagation();
          if (!disabled) setIsOpen(!isOpen);
        }}
        disabled={disabled}
        // `-mx-1`: the 20px box stays the TAP target, but its layout footprint
        // shrinks to 12px so the Row-1 gap (7px) is measured from the GLYPH,
        // not from 4px of empty box on each side. Measured on the 402px
        // instance header before the change: emoji-glyph → name = 11px against
        // a 7px row gap (operator round 10, 2026-09-07: "larger than necessary").
        className="flex h-5 w-5 -mx-1 items-center justify-center shrink-0 rounded text-[var(--app-hint)] hover:text-[var(--app-fg)] hover:bg-[var(--app-hover)] transition-colors focus-visible:ring-0 disabled:opacity-50 disabled:cursor-not-allowed"
        title={emoji ? "Change emoji" : "Add emoji"}
        aria-label={emoji ? "Change session emoji" : "Add session emoji"}
      >
        {emoji ? (
          <span className="text-[length:var(--text-body)] leading-none">
            {emoji}
          </span>
        ) : (
          <svg
            className="h-3 w-3"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
          >
            <circle cx="12" cy="12" r="10" />
            <path d="M8 14s1.5 2 4 2 4-2 4-2" />
            <line x1="9" y1="9" x2="9.01" y2="9" />
            <line x1="15" y1="9" x2="15.01" y2="9" />
          </svg>
        )}
      </BareButton>

      {isOpen && (
        <>
          {/* Backdrop overlay */}
          <div
            data-tap-layer=""
            className="fixed inset-0 z-50 bg-black/30"
            onClick={() => setIsOpen(false)}
          />
          {/* Picker positioned within the visual viewport */}
          <div
            ref={overlayRef}
            data-tap-layer=""
            className="fixed z-50 rounded-lg shadow-2xl border border-[var(--app-border)] overflow-hidden bg-[var(--app-bg)]"
            style={{
              top: `${clampedTop}px`,
              left: `calc(50% - ${PICKER_WIDTH / 2}px)`,
              width: `${PICKER_WIDTH}px`,
            }}
          >
            {/* Custom search input — replaces the picker's built-in search
                bar (searchDisabled in EmojiPickerBody) so we can drive keyword-augmented
                search across the emojilib dataset. */}
            <input
              autoCapitalize="none"
              type="text"
              value={search}
              onChange={e => setSearch(e.target.value)}
              onClick={e => e.stopPropagation()}
              placeholder="Search emoji..."
              aria-label="Search emoji"
              autoFocus
              className="w-full border-b border-[var(--app-border)] bg-[var(--app-bg)] px-3 text-sm text-[var(--app-fg)] outline-none placeholder:text-[var(--app-hint)]"
              style={{ height: `${INPUT_HEIGHT}px` }}
            />

            <EmojiPickerBody
              search={search}
              width={PICKER_WIDTH}
              height={GRID_HEIGHT}
              onSelect={handleSelect}
            />
            {emoji && (
              <Button
                type="button"
                variant="ghost"
                onClick={e => {
                  e.stopPropagation();
                  handleSelect(null);
                }}
                className="h-auto w-full rounded-none border-t border-[var(--app-border)] bg-[var(--app-bg)] px-3 py-2 text-sm font-normal text-[var(--app-hint)] hover:bg-[var(--app-hover)]"
              >
                Remove emoji
              </Button>
            )}
          </div>
        </>
      )}
    </>
  );
}
