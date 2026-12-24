// SPDX-License-Identifier: AGPL-3.0-only
import { Button } from "@/components/ui/button";
import type { KeptWords } from "@/hooks/notesKeeper";

/**
 * #3636: what every notes field says below its text. A save that failed or was
 * refused, and a person's words that are not in the notes: a newer text stands
 * there, or they could not be saved. They are on the device until he adds or
 * discards them. One box per entry (R10-a).
 */
export function NotesKeptPanel(props: {
  kept: KeptWords[];
  error?: string | null;
}) {
  const boxes = props.kept.map(({ id, sentence, content, add, discard }) => (
    <div
      key={id}
      role="status"
      className="mt-1 rounded-md border border-[var(--app-border)] px-3 py-2 text-xs text-[var(--app-fg)]"
    >
      <p>{sentence}</p>
      <p className="mt-1 max-h-32 overflow-y-auto whitespace-pre-wrap break-words text-[var(--app-hint)]">
        {[content.text, ...content.attachments.map(a => a.name)]
          .filter(Boolean)
          .join("\n")}
      </p>
      <div className="mt-1 flex justify-end gap-2">
        <Button type="button" size="sm" variant="ghost" onClick={discard}>
          Discard
        </Button>
        <Button type="button" size="sm" variant="outline" onClick={add}>
          Add them to the notes
        </Button>
      </div>
    </div>
  ));
  return (
    <>
      {props.error ? (
        <p className="text-xs text-red-500">{props.error}</p>
      ) : null}
      {boxes}
    </>
  );
}
