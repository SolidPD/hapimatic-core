// SPDX-License-Identifier: AGPL-3.0-only
import { useState } from "react";
import type { AskParts } from "./askParts";
import { TapRow } from "./FileChanges";

/** So much of a text stands there at once; each tap shows ten times as much. */
const SIGNS = 20_000;

/** A plain text in a box. It is not coloured, so that a long one costs little. */
function PlainText(props: { text: string; open: boolean; label: string }) {
  const [taps, setTaps] = useState(props.open ? 1 : 0);
  if (taps === 0) {
    return <TapRow label={props.label} onTap={() => setTaps(1)} />;
  }
  const limit = SIGNS * 10 ** (taps - 1);
  return (
    <div className="overflow-hidden rounded-md bg-[var(--app-code-bg)]">
      <pre className="m-0 whitespace-pre-wrap p-2 font-mono text-xs text-[var(--app-fg)] [overflow-wrap:anywhere]">
        {props.text.slice(0, limit)}
      </pre>
      {props.text.length > limit ? (
        <TapRow
          label={
            props.text.length <= limit * 10
              ? `Show all (${props.text.length.toLocaleString("en-US")} characters)`
              : `Show more (${props.text.length.toLocaleString("en-US")} characters in all)`
          }
          onTap={() => setTaps(taps + 1)}
        />
      ) : null}
    </div>
  );
}

const LABEL = "mb-1 text-xs font-medium text-[var(--app-hint)]";

/** What a question asks for beside its input, below it on the opened card (#7963). */
export function AskedParts(props: { parts: AskParts | null }) {
  if (!props.parts) return <p className="text-sm">A part cannot be shown</p>;
  const { opened, asWritten, rest, ids } = props.parts;
  if (opened.length === 0 && !asWritten && !rest && !ids) return null;
  return (
    <div className="mt-2 flex flex-col gap-2">
      {asWritten ? (
        <PlainText text={asWritten} open={false} label="As written" />
      ) : null}
      {opened.length > 0 ? (
        <div className="flex flex-col gap-1 text-sm text-[var(--app-fg)]">
          {opened.map(({ label, text }) => (
            <div
              key={`${label}:${text.slice(0, 40)}`}
              className="whitespace-pre-wrap [overflow-wrap:anywhere]"
            >
              {label ? (
                <span className="text-xs text-[var(--app-hint)]">{label} </span>
              ) : null}
              {text}
            </div>
          ))}
        </div>
      ) : null}
      {rest ? (
        <div>
          <div className={LABEL}>Also sent</div>
          <PlainText text={rest} open label="" />
        </div>
      ) : null}
      {ids ? (
        <div>
          <div className={LABEL}>Ids and times</div>
          <PlainText text={ids} open label="" />
        </div>
      ) : null}
    </div>
  );
}
