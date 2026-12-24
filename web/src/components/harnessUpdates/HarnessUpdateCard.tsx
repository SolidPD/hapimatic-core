// SPDX-License-Identifier: AGPL-3.0-only
import { RefreshCw, ArrowRight } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { HoverTooltip } from "@/components/ui/tooltip";
import { formatRelativeTime } from "@/lib/sessionHelpers";
import {
  HARNESS_INSTALLED_MAX_AGE_MS,
  HARNESS_LATEST_MAX_AGE_MS,
} from "@hapi/protocol";
import type {
  RedactedHarnessDescriptor,
  HarnessDetectionState,
} from "@/types/harnessUpdates";

/** Whether a reading of `version` taken at `checkedAt` is past `maxAgeMs`. */
function readingIsStale(
  version: string | null | undefined,
  checkedAt: number | null | undefined,
  maxAgeMs: number,
  now: number
): boolean {
  if (version == null) return false;
  return checkedAt == null || now - checkedAt > maxAgeMs;
}

/** The age of a reading, or `never` when it has none (#6549). */
function readingAge(checkedAt: number | null | undefined): string {
  return checkedAt == null
    ? "never"
    : (formatRelativeTime(checkedAt) ?? "never");
}

/**
 * One harness row (epic #1769 Sub-Issue D, issue #1773 — R1/R5/R9): display name,
 * installed→latest versions, last-checked relative time, an "update available"
 * indicator, and the "Review impact" button (the ONLY action #1773 renders — the
 * Update + Rollback controls are #1774's scope, mounted at the documented seam).
 *
 * Presentational: the page owns the review mutation and passes `onReviewImpact`
 * plus the button's live label/disabled state (so an in-flight analysis reads
 * "Analyzing…").
 */
export function HarnessUpdateCard({
  descriptor,
  state,
  onReviewImpact,
  reviewLabel = "Review impact",
  reviewDisabled = false,
  onCheckNow,
  checkingNow = false,
  checkNote = null,
  checkError = null,
  reviewError = null,
}: {
  descriptor: RedactedHarnessDescriptor;
  state: HarnessDetectionState | null;
  onReviewImpact?: () => void;
  reviewLabel?: string;
  reviewDisabled?: boolean;
  // #1775 (Sub-Issue F): "Check now" — always available (checking is how you
  // discover an update), so it is NOT gated on updateAvailable. The page owns the
  // mutation and passes the handler + live state, keeping this card presentational.
  onCheckNow?: () => void;
  checkingNow?: boolean;
  checkNote?: string | null;
  /** #7566: why the last check or review failed, each beside its own button. */
  checkError?: string | null;
  reviewError?: string | null;
}) {
  const installed = state?.installed_version ?? "unknown";
  const latest = state?.latest_version ?? "unknown";
  const updateAvailable = state?.update_available === true;
  const lastChecked =
    state?.last_checked_at != null
      ? formatRelativeTime(state.last_checked_at)
      : null;
  // #6549 (XR-1 D3): the ages of the last successful installed and latest
  // readings, shown on the version row only when something is off (an error,
  // or a reading past the bound the server re-reads at).
  const now = Date.now();
  const showReadingAges =
    state != null &&
    (Boolean(state.last_error) ||
      readingIsStale(
        state.installed_version,
        state.installed_checked_at,
        HARNESS_INSTALLED_MAX_AGE_MS,
        now
      ) ||
      readingIsStale(
        state.latest_version,
        state.latest_checked_at,
        HARNESS_LATEST_MAX_AGE_MS,
        now
      ));
  const installedAge = readingAge(state?.installed_checked_at);
  const latestAge = readingAge(state?.latest_checked_at);

  return (
    <section
      data-testid={`harness-card-${descriptor.id}`}
      className="flex flex-col gap-2 rounded-md border border-[var(--app-secondary-bg)] bg-[var(--app-secondary-bg)]/40 px-3 py-2.5"
    >
      <div className="flex items-center gap-2">
        <span
          className={
            /* design-tokens-allow: 15px header size, above the --text-label-strong ladder cap */ "min-w-0 flex-1 truncate text-[15px] font-semibold text-[var(--app-fg)]"
          }
        >
          {descriptor.display_name}
        </span>
        {descriptor.is_session_backend && (
          <Badge variant="subscription" className="flex-shrink-0">
            session backend
          </Badge>
        )}
        {updateAvailable ? (
          <Badge
            variant="mint"
            className="flex-shrink-0"
            data-testid={`harness-update-available-${descriptor.id}`}
          >
            Update available
          </Badge>
        ) : (
          <Badge variant="success" className="flex-shrink-0">
            Up to date
          </Badge>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[length:var(--text-body)] text-[var(--app-hint)]">
        <span className="font-mono text-[var(--app-fg)]">{installed}</span>
        {updateAvailable && (
          <>
            <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
            <span className="font-mono text-[var(--app-accent)]">{latest}</span>
          </>
        )}
        <span aria-hidden="true">·</span>
        <span>{lastChecked ? `checked ${lastChecked}` : "never checked"}</span>
        {showReadingAges && (
          // flex-1 + min-w-0: the span keeps to this row and truncates instead
          // of wrapping onto a new line at 393 px.
          <HoverTooltip
            content={`Last good readings: installed ${installedAge}, latest ${latestAge}`}
          >
            <span
              data-testid={`harness-reading-ages-${descriptor.id}`}
              className="min-w-0 flex-1 truncate"
            >
              <span aria-hidden="true">· </span>
              read: installed {installedAge} · latest {latestAge}
            </span>
          </HoverTooltip>
        )}
      </div>

      {state?.last_error && (
        <p
          data-testid={`harness-card-error-${descriptor.id}`}
          className="text-[length:var(--text-body-dense)] text-[var(--app-badge-warning-text)]"
        >
          Last check reported: {state.last_error}
        </p>
      )}

      {onCheckNow && (
        <div className="flex flex-wrap items-center gap-2 pt-0.5">
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={onCheckNow}
            disabled={checkingNow}
            data-testid={`harness-check-now-${descriptor.id}`}
          >
            <RefreshCw
              className={`mr-1.5 h-3.5 w-3.5 ${checkingNow ? "animate-spin" : ""}`}
              aria-hidden="true"
            />
            {checkingNow ? "Checking…" : "Check now"}
          </Button>
          {checkError ? (
            <span
              role="alert"
              data-testid={`harness-check-error-${descriptor.id}`}
              className="text-[length:var(--text-body-dense)] text-hot"
            >
              {checkError}
            </span>
          ) : (
            checkNote && (
              <span
                data-testid={`harness-check-note-${descriptor.id}`}
                className="text-[length:var(--text-body-dense)] text-[var(--app-hint)]"
              >
                {checkNote}
              </span>
            )
          )}
        </div>
      )}

      {updateAvailable && onReviewImpact && (
        <div className="flex flex-wrap items-center gap-2 pt-0.5">
          <Button
            type="button"
            variant="secondary"
            size="sm"
            onClick={onReviewImpact}
            disabled={reviewDisabled}
            data-testid={`harness-review-impact-${descriptor.id}`}
          >
            <RefreshCw
              className={`mr-1.5 h-3.5 w-3.5 ${reviewDisabled ? "animate-spin" : ""}`}
              aria-hidden="true"
            />
            {reviewLabel}
          </Button>
          {reviewError && (
            <span
              role="alert"
              data-testid={`harness-review-error-${descriptor.id}`}
              className="text-[length:var(--text-body-dense)] text-hot"
            >
              {reviewError}
            </span>
          )}
          {/* #1774: Update + Rollback buttons mount here (their action components
              land in this same web/src/components/harnessUpdates/ directory, with
              the mutation hook at web/src/hooks/mutations/useApplyHarnessUpdate.ts).
              #1773 renders ONLY "Review impact" — no dead/disabled Update button. */}
        </div>
      )}
    </section>
  );
}
