// SPDX-License-Identifier: AGPL-3.0-only
import { isLeftOutNote } from "@hapi/protocol";
import { memo, useMemo, useState, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import type { SessionMetadataSummary } from "@/types/api";
import { basename } from "@/utils/path";
import { linesOf, plain, shortPath, type FileRow } from "./askParts";

/** So much stands there at once; each tap shows ten times as much (#7963). */
const LINES = 400;
const SIGNS = 40_000;

const COLORS: Record<string, string> = {
  "+": "bg-[var(--app-diff-added-bg)] text-[var(--app-diff-added-text)]",
  "-": "bg-[var(--app-diff-removed-bg)] text-[var(--app-diff-removed-text)]",
  "@": "text-[var(--app-hint)]",
};

export function TapRow(props: { label: string; onTap: () => void }) {
  return (
    <Button
      type="button"
      variant="ghost"
      className="h-auto w-full justify-start whitespace-normal rounded-none px-2 py-1.5 text-left text-xs font-normal text-[var(--app-link)] hover:text-[var(--app-link)]"
      onClick={props.onTap}
    >
      {props.label}
    </Button>
  );
}

/** How many of these lines fit within the two limits, and a cut last one. */
function within(lines: string[], most: number, signs: number): string[] {
  const shown: string[] = [];
  let left = signs;
  for (const line of lines) {
    if (shown.length >= most || left <= 0) break;
    shown.push(line.length > left ? line.slice(0, left) : line);
    left -= line.length + 1;
  }
  return shown;
}

/** One change, line by line as it came. */
function ChangeText(props: { file: FileRow; open: boolean }) {
  const { text, sign } = props.file;
  const [taps, setTaps] = useState(props.open ? 1 : 0);
  const lines = useMemo(() => linesOf(text), [text]);
  const count = `${lines.length.toLocaleString("en-US")} ${lines.length === 1 ? "line" : "lines"}`;
  if (text === "") {
    const word =
      props.file.word === "Moved"
        ? "No change in the text"
        : sign
          ? "The file is empty"
          : "No text came with this change";
    return <Note>{word}</Note>;
  }
  if (isLeftOutNote(text)) return <Note>{text}</Note>;
  if (taps === 0) {
    return (
      <TapRow label={`Show the change (${count})`} onTap={() => setTaps(1)} />
    );
  }
  const shown = within(
    lines,
    LINES * 10 ** (taps - 1),
    SIGNS * 10 ** (taps - 1)
  );
  const isWhole =
    shown.length === lines.length && shown.at(-1) === lines.at(-1);
  return (
    <>
      <div className="font-mono text-xs">
        {shown.map((line, at) => {
          const first = sign || line.charAt(0);
          return (
            <div
              key={at}
              className={cn(
                "whitespace-pre-wrap px-2 [overflow-wrap:anywhere]",
                COLORS[first]
              )}
            >
              {plain(`${sign}${line}`) || " "}
            </div>
          );
        })}
      </div>
      {isWhole ? null : (
        <TapRow
          label={
            lines.length <= LINES * 10 ** taps &&
            text.length <= SIGNS * 10 ** taps
              ? `Show all ${count}`
              : `Show more (${count} in all)`
          }
          onTap={() => setTaps(taps + 1)}
        />
      )}
    </>
  );
}

function Note(props: { children: ReactNode }) {
  return (
    <div className="px-2 py-1 text-xs text-[var(--app-hint)]">
      {props.children}
    </div>
  );
}

function Path(props: { path: string }) {
  const name = basename(props.path);
  const folder = props.path.endsWith(name)
    ? props.path.slice(0, -name.length)
    : "";
  return (
    <span className="whitespace-pre-wrap font-mono [overflow-wrap:anywhere]">
      {folder ? (
        <span className="text-[var(--app-hint)]">{plain(folder)}</span>
      ) : null}
      <span className="text-[var(--app-fg)]">
        {plain(folder ? name : props.path)}
      </span>
    </span>
  );
}

/** The files of a change, each with its word, its folder and its text (#7963). */
export const FileChanges = memo(function FileChanges(props: {
  files: FileRow[];
  metadata: SessionMetadataSummary | null;
}) {
  // The changes stand open until the limit is reached, in their order
  let lines = 0;
  let signs = 0;
  return (
    <div className="flex flex-col gap-2">
      {props.files.map((file, at) => {
        const isOpen = at === 0 || (lines < LINES && signs < SIGNS);
        lines += file.sign
          ? file.added + file.removed
          : linesOf(file.text).length;
        signs += file.text.length;
        return (
          <div
            key={file.path}
            className="overflow-hidden rounded-md border border-[var(--app-border)] bg-[var(--app-subtle-bg)]"
          >
            <div className="flex items-baseline gap-2 border-b border-[var(--app-border)] px-2 py-1 text-xs last:border-b-0">
              <span className="shrink-0 text-[var(--app-hint)]">
                {file.word}
              </span>
              <span className="min-w-0 flex-1">
                <Path path={shortPath(file.path, props.metadata)} />
                {file.to !== null ? (
                  <>
                    {" to "}
                    <Path path={shortPath(file.to, props.metadata)} />
                  </>
                ) : null}
              </span>
              {file.added + file.removed > 0 ? (
                <span className="shrink-0 font-mono text-[var(--app-hint)]">
                  {file.added > 0 ? `+${file.added}` : ""}
                  {file.added > 0 && file.removed > 0 ? " " : ""}
                  {file.removed > 0 ? `-${file.removed}` : ""}
                </span>
              ) : null}
            </div>
            <ChangeText file={file} open={isOpen} />
          </div>
        );
      })}
    </div>
  );
});
