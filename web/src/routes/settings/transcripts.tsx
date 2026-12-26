// SPDX-License-Identifier: AGPL-3.0-only
import { useState } from "react";
import { ScrollText } from "lucide-react";
import { useNavigate } from "@tanstack/react-router";
import type { TranscriptSort, TranscriptSummary } from "@hapi/protocol/schemas";
import {
  CLAUDE_DEFAULT_RETENTION_DAYS,
  type TranscriptArchiveStatus,
} from "@hapi/protocol/transcriptArchive";
import {
  SettingsSectionHeader,
  TitleChip,
} from "@/components/settings/SettingsSectionHeader";
import { DenseRow } from "@/components/ui/DenseRow";
import { KVGrid } from "@/components/ui/KVGrid";
import { FilterChip } from "@/components/ui/FilterChip";
import {
  SegmentedToggle,
  type SegmentedToggleOption,
} from "@/components/ui/SegmentedToggle";
import { Button } from "@/components/ui/button";
import { BareButton } from "@/components/ui/BareButton";
import { HoverTooltip } from "@/components/ui/tooltip";
import { useToast } from "@/components/Toast";
import { DirectoryBrowser } from "@/components/NewSession/DirectoryBrowser";
import { TranscriptReader } from "@/components/transcripts/TranscriptReader";
import type { ApiClient } from "@/api/client";
import { useAppContext } from "@/lib/app-context";
import { useDocumentTitle } from "@/hooks/useDocumentTitle";
import { useEmojiFavicon } from "@/hooks/useEmojiFavicon";
import { formatRelativeTime } from "@/lib/sessionHelpers";
import { formatBytes } from "@/utils/formatBytes";
import {
  type TranscriptFilters,
  useResumeTranscript,
  useTranscriptFilterOptions,
  useTranscripts,
} from "@/hooks/queries/useTranscripts";

/**
 * TranscriptsPage: the `/settings/transcripts` route (issue #3839). The Claude
 * Code transcripts on this node, including those of sessions deleted since, for
 * as long as Claude Code keeps them (30 days by default, #7805), scoped to the
 * caller's namespace (D27): full-text search,
 * filters (date, harness, account, repo, linked issue), sort, in-place reading
 * through the chat renderers (R3), and one-click resume (R4, D28).
 *
 * Registered in BOTH `router.tsx` (route) and `settings/index.tsx` (nav row) —
 * the #2344 lesson: an unregistered route is an invisible page.
 */

const SORT_OPTIONS: SegmentedToggleOption<TranscriptSort>[] = [
  { value: "newest", label: "Newest" },
  { value: "oldest", label: "Oldest" },
  { value: "largest", label: "Largest" },
];

type Range = "any" | "7d" | "30d";
const RANGE_OPTIONS: SegmentedToggleOption<Range>[] = [
  { value: "any", label: "Any time" },
  { value: "7d", label: "7 days" },
  { value: "30d", label: "30 days" },
];
const DAY_MS = 24 * 60 * 60 * 1000;

const SELECT_CLASS =
  "rounded-md border border-[var(--app-border)] bg-[var(--app-secondary-bg)] px-2 py-1 text-[length:var(--text-body)] text-[var(--app-fg)]";

function fmtDate(ms: number | null): string {
  return ms === null ? "—" : new Date(ms).toLocaleString();
}

/**
 * Display title for a transcript row. A slash-command launch records its first
 * prompt as Claude Code's `<command-message>…<command-name>/x</command-name>
 * <command-args>…</command-args>` envelope; show it as "/x args" instead of raw
 * markup. Display-only — the indexed text stays verbatim for search.
 */
export function displayTitle(raw: string): string {
  return (
    raw
      .replace(/<command-message>[\s\S]*?<\/command-message>/g, " ")
      .replace(/<\/?[a-z][a-z-]*>/g, " ")
      // A title capped mid-envelope ends in a partial tag ("… <command-args").
      .replace(/<\/?[a-z-]*$/, "")
      .replace(/\s+/g, " ")
      .trim()
  );
}

function fmtSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** #7056: the pause while a start checks the archive; the one that is no fault. */
const CHECKING = "reconciling";

/**
 * #7056: the transcript archive's pause codes in plain words (the server's
 * `services/transcriptArchive/archiver.ts` `runTick` and `archiveRoot.ts`
 * `validate`). An unknown code is shown as it is.
 */
const ARCHIVE_PAUSE_TEXT: Record<string, string> = {
  "disk-low": "free space is below the floor",
  "preflight-space": "not enough free space for the first copy",
  "lock-held": "another server holds the archive",
  "lock-held-elsewhere":
    "another machine holds the archive, nothing here is copied",
  "lock-failed": "the archive's lock file cannot be opened",
  [CHECKING]: "the archive is being checked",
  "reconcile-failed": "the archive check failed",
  "tmp-cross-device": "the archive's tmp folder is on another disk",
  "copy-failing": "the archive folder takes no copies",
  "tick-failed": "the last pass failed",
  "settings-unreadable": "the server's settings file cannot be read",
  "root-missing": "the archive folder is missing",
  "root-not-mounted": "the archive disk is not mounted",
  "root-unwritable": "the archive folder is not writable",
  "root-unreadable": "the archive folder cannot be read",
  "root-timeout": "the archive folder does not answer",
  "root-not-owned": "the archive folder belongs to another user",
  "root-invalid": "the archive folder setting is not valid",
  "root-in-source-repo": "the archive folder is inside the source repository",
  "root-in-index-root": "the archive folder is inside a transcript folder",
  "root-in-claude-dir": "the archive folder is inside ~/.claude",
  "root-in-git-worktree": "the archive folder is inside a git work tree",
  "root-in-uploads": "the archive folder is inside an uploads folder",
};

/** #7056 R11: why the keep-time hold is off, in plain words. */
const ARCHIVE_HOLD_TEXT: Record<string, string> = {
  "version-unknown": "Claude Code version unknown",
  "version-older": "Claude Code older than 2.1.310",
  managed: "a managed setting sets the keep-time",
  "source-disk-low": "the transcript disk is low",
  "state-unwritten": "its state file is not written",
  "host-settings-unreadable": "~/.claude/settings.json cannot be read",
  stopped: "the archive stopped",
  test: "test instance",
};

/**
 * The archive's one status line (#7056 R11): "Archive: N transcripts, size ·
 * last check <age>" (the end of the last scan, whether or not it copied), or
 * "Archive paused: <reason>"; what cannot be read comes first, as "Archive
 * incomplete: N folders or files cannot be read"; a keep-time hold that is off adds "· keep-time
 * hold off: <reason>" (the reason is left out while paused, where it would
 * repeat the line).
 */
export function archiveStatusLine(archive: TranscriptArchiveStatus): string {
  const lastCheck =
    archive.lastPassAtMs === null
      ? "first pass running"
      : `last check ${formatRelativeTime(archive.lastPassAtMs) ?? "unknown"}`;
  const missed = archive.unreadable ?? 0;
  const label = missed
    ? `Archive incomplete: ${missed.toLocaleString()} ${missed === 1 ? "folder or file" : "folders or files"} cannot be read ·`
    : "Archive:";
  const head =
    archive.paused !== null
      ? `Archive paused: ${ARCHIVE_PAUSE_TEXT[archive.paused] ?? archive.paused}`
      : `${label} ${archive.transcripts.toLocaleString()} transcripts, ${formatBytes(archive.gzBytes)} · ${lastCheck}`;
  if (archive.hold === "on") return head;
  const reason = archive.hold.startsWith("off:")
    ? archive.hold.slice("off:".length)
    : archive.hold;
  // The other server's own state file decides the hold there.
  if (archive.paused === "lock-held") return head;
  if (reason === "paused") return `${head} · keep-time hold off`;
  return `${head} · keep-time hold off: ${ARCHIVE_HOLD_TEXT[reason] ?? reason}`;
}

/** The line's tooltip: what the archive is, and the counts the line leaves out. */
function archiveTooltip(archive: TranscriptArchiveStatus): string {
  const floor =
    archive.daysToFloor === null
      ? ""
      : ` About ${Math.floor(archive.daysToFloor)} days until free space reaches the floor.`;
  return (
    `${archiveStatusLine(archive)}. Hapimatic's own verified copy of every Claude Code transcript on this node: ` +
    `${archive.files.toLocaleString()} files, ${formatBytes(archive.bytes)} before compression, ` +
    `${archive.pendingFiles.toLocaleString()} waiting, ${archive.errors.toLocaleString()} errors.${floor} ` +
    "While the keep-time hold is on, Hapimatic tells every Claude Code session it starts to keep its transcripts; a claude started elsewhere can still remove them."
  );
}

type PickerState = {
  ccSessionId: string;
  machineId: string;
  initialPath: string;
};

export default function TranscriptsPage() {
  useDocumentTitle("Transcripts - Hapimatic");
  useEmojiFavicon(null);
  const { api } = useAppContext();
  const navigate = useNavigate();
  const { showToast } = useToast();

  const [search, setSearch] = useState("");
  const [submitted, setSubmitted] = useState("");
  const [sort, setSort] = useState<TranscriptSort>("newest");
  const [range, setRange] = useState<Range>("any");
  // The date bound is captured when the range is chosen (not per render), so the
  // query key stays stable and the list does not refetch in a loop.
  const [fromMs, setFromMs] = useState<number | undefined>(undefined);
  const [harness, setHarness] = useState("");
  const [account, setAccount] = useState("");
  const [repo, setRepo] = useState("");
  const [linkedIssue, setLinkedIssue] = useState("");
  const [openId, setOpenId] = useState<string | null>(null);
  const [picker, setPicker] = useState<PickerState | null>(null);

  // Paging is offset-based inside useTranscripts (#4050); every filter here is
  // part of its query key, so any change restarts at the first page.
  const query: TranscriptFilters = {
    ...(submitted ? { q: submitted } : {}),
    ...(fromMs !== undefined ? { fromMs } : {}),
    ...(harness ? { harness } : {}),
    ...(account ? { account } : {}),
    ...(repo ? { repo } : {}),
    ...(linkedIssue ? { linkedIssue: Number(linkedIssue) } : {}),
    sort,
  };
  const list = useTranscripts(api, query);
  const { options } = useTranscriptFilterOptions(api);
  const resume = useResumeTranscript(api);

  const rows = list.transcripts;
  const status = list.status;
  const archive = list.archive;

  function doResume(ccSessionId: string, directory?: string) {
    resume.mutate(
      { ccSessionId, directory },
      {
        onSuccess: result => {
          if (result.type === "needsDirectory") {
            setPicker({
              ccSessionId,
              machineId: result.machineId,
              initialPath: result.suggestedDirectory,
            });
            return;
          }
          setPicker(null);
          showToast(
            result.restoredWorktree
              ? `Restored the worktree at ${result.directory} and resumed the transcript.`
              : "Transcript resumed."
          );
          void navigate({
            to: "/sessions/$sessionId",
            params: { sessionId: result.sessionId },
          });
        },
        onError: error => {
          showToast(`Resume failed: ${error.message}`);
        },
      }
    );
  }

  const activeFilters: Array<{ label: string; clear: () => void }> = [
    ...(harness
      ? [{ label: `Harness: ${harness}`, clear: () => setHarness("") }]
      : []),
    ...(account
      ? [{ label: `Account: ${account}`, clear: () => setAccount("") }]
      : []),
    ...(repo ? [{ label: `Repo: ${repo}`, clear: () => setRepo("") }] : []),
    ...(linkedIssue
      ? [{ label: `Issue #${linkedIssue}`, clear: () => setLinkedIssue("") }]
      : []),
  ];

  return (
    <div
      data-testid="settings-transcripts-root"
      className="h-full overflow-y-auto"
    >
      <SettingsSectionHeader
        icon={<TitleChip icon={ScrollText} accent="var(--accent-mint)" />}
        title="Transcripts"
      />
      <div className="mx-auto flex w-full max-w-content flex-col gap-3 px-4 pb-6">
        <p
          className="text-xs text-[var(--app-hint)]"
          data-testid="transcripts-scope-banner"
        >
          {/* #7805: `archive` is null for the archive switched off, for a caller
              who does not own the node and before an answer, so the text without
              it holds in all of these. The copies are not masked, so the
              sentence about masking stands before the one about them. */}
          The Claude Code transcripts on this node, scoped to your namespace,
          including sessions that have since been deleted. Secret tokens are
          masked. A transcript stays for as long as Claude Code keeps it,{" "}
          {CLAUDE_DEFAULT_RETENTION_DAYS} days by default.
          {archive
            ? " The copies in Hapimatic's archive stay after that, but are not listed here."
            : null}
        </p>

        {status?.disabled ? (
          // #4053 (M8): "Indexed 0 of 0" over a stale list read as "you have
          // no transcripts"; say what is actually happening.
          <p
            className="text-xs text-[var(--app-hint)]"
            data-testid="transcripts-index-disabled"
          >
            Indexing is disabled on this instance — the list and search reflect
            the last index, and new transcripts are not added.
          </p>
        ) : status ? (
          <p
            className="text-xs text-[var(--app-hint)]"
            data-testid="transcripts-index-status"
          >
            Indexed {status.indexed} of {status.total}
            {status.fts5 ? "" : " · search is running in basic mode"}
          </p>
        ) : null}

        {archive ? (
          // #7056 R11: one line, truncated on a narrow screen; the tooltip
          // carries the whole line and the counts it leaves out.
          <HoverTooltip content={archiveTooltip(archive)} align="start">
            <p
              tabIndex={0}
              className={`truncate text-xs ${
                (archive.paused !== null && archive.paused !== CHECKING) ||
                archive.hold !== "on" ||
                archive.unreadable
                  ? "text-[var(--status-warn)]"
                  : "text-[var(--app-hint)]"
              }`}
              data-testid="transcripts-archive-status"
            >
              {archiveStatusLine(archive)}
            </p>
          </HoverTooltip>
        ) : null}

        <form
          className="flex gap-2"
          onSubmit={e => {
            e.preventDefault();
            setSubmitted(search.trim());
          }}
        >
          <input
            className={`${SELECT_CLASS} min-w-0 flex-1`}
            type="search"
            placeholder='Search transcripts (use "quotes" for a phrase)'
            value={search}
            onChange={e => setSearch(e.target.value)}
            aria-label="Search transcripts"
            data-testid="transcripts-search"
          />
          <Button type="submit" size="sm">
            Search
          </Button>
        </form>

        <div className="flex flex-wrap items-center gap-2">
          <SegmentedToggle
            options={RANGE_OPTIONS}
            value={range}
            onChange={next => {
              setRange(next);
              setFromMs(
                next === "any"
                  ? undefined
                  : Date.now() - (next === "7d" ? 7 : 30) * DAY_MS
              );
            }}
            ariaLabel="Date range"
            testIdPrefix="transcripts-range"
          />
          <SegmentedToggle
            options={SORT_OPTIONS}
            value={sort}
            onChange={setSort}
            ariaLabel="Sort"
            testIdPrefix="transcripts-sort"
          />
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <select
            className={SELECT_CLASS}
            value={harness}
            onChange={e => setHarness(e.target.value)}
            aria-label="Harness"
          >
            <option value="">All harnesses</option>
            {(options?.harnesses ?? []).map(h => (
              <option key={h} value={h}>
                {h}
              </option>
            ))}
          </select>
          <select
            className={SELECT_CLASS}
            value={account}
            onChange={e => setAccount(e.target.value)}
            aria-label="Account"
          >
            <option value="">All accounts</option>
            {(options?.accounts ?? []).map(a => (
              <option key={a} value={a}>
                {a}
              </option>
            ))}
          </select>
          <select
            className={SELECT_CLASS}
            value={repo}
            onChange={e => setRepo(e.target.value)}
            aria-label="Repo"
          >
            <option value="">All repos</option>
            {(options?.repos ?? []).map(r => (
              <option key={r} value={r}>
                {r}
              </option>
            ))}
          </select>
          <select
            className={SELECT_CLASS}
            value={linkedIssue}
            onChange={e => setLinkedIssue(e.target.value)}
            aria-label="Linked issue"
            data-testid="transcripts-issue-filter"
          >
            <option value="">Any linked issue</option>
            {(options?.linkedIssues ?? []).map(n => (
              <option key={n} value={String(n)}>
                #{n}
              </option>
            ))}
          </select>
        </div>

        {activeFilters.length > 0 ? (
          <div className="flex flex-wrap gap-2">
            {activeFilters.map(f => (
              <FilterChip
                key={f.label}
                label={f.label}
                active
                onClick={f.clear}
                ariaLabel={`Clear ${f.label}`}
              />
            ))}
          </div>
        ) : null}

        {list.isLoading ? (
          <p className="py-6 text-sm text-[var(--app-hint)]">
            Loading transcripts…
          </p>
        ) : list.isError ? (
          <p
            className="py-6 text-sm text-[var(--app-hint)]"
            data-testid="transcripts-error"
          >
            The transcript list is unavailable on this instance.
          </p>
        ) : rows.length === 0 ? (
          <p
            className="py-6 text-sm text-[var(--app-hint)]"
            data-testid="transcripts-empty"
          >
            {status?.disabled
              ? "Indexing is disabled on this instance, so there is nothing to search."
              : "No transcripts match."}
          </p>
        ) : (
          <div className="flex flex-col" data-testid="transcripts-list">
            {rows.map(t => (
              <TranscriptRow
                key={t.ccSessionId}
                api={api}
                transcript={t}
                open={openId === t.ccSessionId}
                onToggle={() =>
                  setOpenId(openId === t.ccSessionId ? null : t.ccSessionId)
                }
                onResume={() => doResume(t.ccSessionId)}
                resuming={
                  resume.isPending &&
                  resume.variables?.ccSessionId === t.ccSessionId
                }
              />
            ))}
            {list.loadMoreError ? (
              <p
                className="py-2 text-xs text-[var(--app-hint)]"
                data-testid="transcripts-load-more-error"
              >
                Couldn't load more transcripts. Try again.
              </p>
            ) : null}
            {list.hasMore ? (
              <Button
                variant="ghost"
                size="sm"
                onClick={list.loadMore}
                disabled={list.isLoadingMore}
                data-testid="transcripts-show-more"
              >
                {list.isLoadingMore
                  ? "Loading…"
                  : `Show more (${rows.length} of ${list.total})`}
              </Button>
            ) : null}
          </div>
        )}
      </div>

      {picker && api ? (
        <DirectoryBrowser
          api={api}
          machineId={picker.machineId}
          initialPath={picker.initialPath}
          onSelect={path => doResume(picker.ccSessionId, path)}
          onClose={() => setPicker(null)}
        />
      ) : null}
    </div>
  );
}

function TranscriptRow(props: {
  api: ApiClient | null;
  transcript: TranscriptSummary;
  open: boolean;
  onToggle: () => void;
  onResume: () => void;
  resuming: boolean;
}) {
  const t = props.transcript;
  const title = displayTitle(t.title ?? t.firstPrompt ?? "") || t.ccSessionId;
  const sub = [
    fmtDate(t.lastActivityMs),
    t.repo,
    t.linkedIssue !== null ? `#${t.linkedIssue}` : null,
    t.hasSessionRow ? null : "deleted session",
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <div
      className="border-b border-[var(--app-hover)]"
      data-testid="transcript-row"
    >
      <BareButton
        type="button"
        // BareButton's base is `inline-flex justify-center whitespace-nowrap`,
        // which lets the row overflow its parent and centers it off-screen on a
        // phone (measured at 393px: row 1325px wide, left -473px). Start-align,
        // allow wrapping, and let the row shrink so each line truncates instead.
        className="w-full justify-start whitespace-normal text-left"
        onClick={props.onToggle}
        aria-expanded={props.open}
      >
        <DenseRow
          className="w-full min-w-0"
          label={
            <span className="flex min-w-0 flex-col">
              <span className="truncate text-[var(--app-fg)]">{title}</span>
              <span className="truncate text-xs text-[var(--app-hint)]">
                {sub}
              </span>
            </span>
          }
          trailing={
            <span className="text-xs text-[var(--app-hint)]">
              {fmtSize(t.sizeBytes)}
            </span>
          }
        />
      </BareButton>
      {t.snippet ? (
        <p
          className="px-3 pb-2 text-xs text-[var(--app-hint)]"
          data-testid="transcript-snippet"
        >
          {t.snippet}
        </p>
      ) : null}
      {props.open && props.api ? (
        <div className="flex flex-col gap-3 px-3 pb-4">
          <KVGrid
            items={[
              { key: "Started", value: fmtDate(t.startedAtMs) },
              { key: "Last activity", value: fmtDate(t.lastActivityMs) },
              { key: "Directory", value: t.cwd ?? "—" },
              { key: "Branch", value: t.gitBranch ?? "—" },
              { key: "Account", value: t.account ?? "—" },
              { key: "Messages", value: String(t.messageCount) },
            ]}
          />
          <div>
            <Button
              size="sm"
              onClick={props.onResume}
              disabled={props.resuming}
              data-testid="transcript-resume"
            >
              {props.resuming ? "Resuming…" : "Resume in a new session"}
            </Button>
          </div>
          <TranscriptReader api={props.api} ccSessionId={t.ccSessionId} />
        </div>
      ) : null}
    </div>
  );
}
