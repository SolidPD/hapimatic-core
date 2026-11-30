// SPDX-License-Identifier: AGPL-3.0-only
import { Fragment } from "react";
import { splitPinTextLinks } from "@hapi/protocol";
import { HoverTooltip } from "@/components/ui/tooltip";
import { linkTooltip } from "@/components/pins/StepsList";

/**
 * #6449 (R11, D8): a pin's stored `plainText`, exactly as the agent wrote it —
 * the fallback every pin carries for any surface that cannot render it.
 *
 * #6927 (R5): each http or https URL in it is a link that opens in a new tab,
 * showing the whole URL, so a link an author put only here can be followed.
 * Everything else is plain text that React escapes; there is no markdown, so
 * no label can hide where a link goes.
 */
export function PinTextView(props: { text: string }) {
  return (
    <pre className="mt-2 max-h-96 overflow-auto whitespace-pre-wrap break-words rounded-md border border-[var(--app-border)] bg-[var(--app-bg)] p-2 font-mono text-[length:var(--text-body-dense)] text-[var(--app-fg)]">
      {splitPinTextLinks(props.text).map((run, index) =>
        "link" in run ? (
          <HoverTooltip key={index} content={linkTooltip(run.link)}>
            <a
              href={run.link}
              target="_blank"
              rel="noopener noreferrer"
              className="break-all underline decoration-dotted underline-offset-2"
              style={{ color: "var(--view-accent-terminal)" }}
            >
              {run.link}
            </a>
          </HoverTooltip>
        ) : (
          <Fragment key={index}>{run.text}</Fragment>
        )
      )}
    </pre>
  );
}
