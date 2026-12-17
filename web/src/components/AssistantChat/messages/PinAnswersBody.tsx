// SPDX-License-Identifier: AGPL-3.0-only
import { useCallback, useMemo, type ReactElement, type ReactNode } from "react";
import {
  normalizePinId,
  parsePinAnswersMessage,
  splitOperatorMessage,
  type PinAnswersEntry,
} from "@hapi/protocol";
import { PinIdControl } from "@/components/pins/PinIdControl";
import { registerPinAnswersCopyText } from "@/lib/pinAnswersCopy";

function describe(entry: PinAnswersEntry): string {
  const parts: string[] = [];
  // #6539: checked first. A dismissed pin with a saved folder also carries
  // `savedTo`, and it must read as dismissed, never as an answer or a save.
  if (entry.dismissed === true) {
    parts.push("dismissed by you");
  } else if (entry.answer) {
    parts.push(`${entry.answer.choice}. ${entry.answer.label}`);
    // #6452: an answer beside an automatic pick was made by the deadline.
    if (entry.automaticPick) parts.push("automatic");
  } else if (entry.writeIn !== undefined) {
    // #6803: the operator's own answer; a fixed token, as on the summary line,
    // so the words show only in the message's Raw block.
    parts.push("write-in");
  } else if (entry.automaticPick) {
    // #6452: the operator moved or stopped the pick (`PinAutomaticPick`).
    parts.push(
      "off" in entry.automaticPick
        ? "automatic pick off"
        : `automatic pick moved to ${entry.automaticPick.local}`
    );
  }
  if (entry.steps) parts.push(`steps ${entry.steps.done}/${entry.steps.total}`);
  const questions = entry.questions?.length ?? 0;
  if (questions > 0) {
    parts.push(`${questions} question${questions === 1 ? "" : "s"}`);
  }
  if (entry.note) parts.push("note");
  // #6540 S-4: the Save this message reports left files out.
  if (entry.notSaved && entry.notSaved.count > 0) {
    parts.push(`${entry.notSaved.count} not saved`);
  }
  return parts.join(" · ");
}

/** The compact body of a `hapi_pin_answers` message (lazy chunk). */
export default function PinAnswersBody(props: {
  text: string;
  /** What a copy from inside the message carries (#6662); defaults to `text`. */
  copyText?: string;
  fallback: ReactNode;
}): ReactElement {
  // The operator's own words can ride the message, after the block (they go
  // last on the wire so the message still begins as a Pins answers message).
  // The chat shows them first: they are what the operator said, and the
  // answers are what they attached to it.
  const { answers, message } = useMemo(
    () => splitOperatorMessage(props.text),
    [props.text]
  );
  const parsed = useMemo(() => parsePinAnswersMessage(answers), [answers]);
  // #6662: a copy from inside the message carries the whole message, marker
  // included (`@/lib/pinAnswersCopy`). React 19's ref-callback cleanup form;
  // a hook, so it sits above the early return.
  const copyText = props.copyText ?? props.text;
  const registerCopy = useCallback(
    (el: HTMLDivElement | null) =>
      el ? registerPinAnswersCopyText(el, copyText) : undefined,
    [copyText]
  );
  if (!parsed.ok) return <>{props.fallback}</>;
  const summary = answers.split("\n", 1)[0] ?? "";
  const start = answers.indexOf("```hapi_pin_answers");
  const raw = start >= 0 ? answers.slice(start) : answers;
  const pins = parsed.block.pins;
  return (
    <div data-pin-answers ref={registerCopy}>
      {message !== undefined ? (
        <p
          data-pin-answers-message
          className="mb-1.5 whitespace-pre-wrap break-words"
        >
          {message}
        </p>
      ) : null}
      <p
        className={`whitespace-pre-wrap break-words ${
          message !== undefined ? "text-[var(--app-hint)]" : ""
        }`}
      >
        {summary}
      </p>
      <details className="mt-1">
        <summary className="cursor-pointer text-[var(--app-hint)]">
          Answers ({pins.length})
        </summary>
        <ul className="mt-1 grid gap-0.5">
          {pins.map((entry, index) => (
            <li key={`${entry.pin}:${index}`} className="min-w-0 truncate">
              <span className="font-semibold">{entry.pin}</span>
              {describe(entry) ? ` → ${describe(entry)}` : null}
              <EntryPinId pinId={entry.pinId} />
            </li>
          ))}
        </ul>
        <details className="mt-1">
          <summary className="cursor-pointer text-[var(--app-hint)]">
            Raw block
          </summary>
          <pre className="mt-1 max-h-72 overflow-auto whitespace-pre-wrap text-xs">
            {raw}
          </pre>
        </details>
      </details>
    </div>
  );
}

/**
 * #6574: an entry's pin ID, last on its line, so the line's truncation cuts the
 * ID and the answer stays readable at 320 px (Pins PM, 2026-11-11). The answers
 * body is read from a chat message and is not gated, so only a value that
 * normalizes to an ID becomes a copy button; anything else shows as plain hint
 * text.
 */
function EntryPinId(props: { pinId: string | undefined }) {
  if (props.pinId === undefined) return null;
  const id = normalizePinId(props.pinId);
  return (
    <>
      {" "}
      {id ? (
        <PinIdControl pinId={id} form="text" />
      ) : (
        <span className="text-[length:var(--text-caption)] text-[var(--app-hint)]">
          {props.pinId}
        </span>
      )}
    </>
  );
}
