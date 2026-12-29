// SPDX-License-Identifier: AGPL-3.0-only
import { Component, useLayoutEffect, type ReactNode } from "react";
import type { RootOptions } from "react-dom/client";
import type { ApiClient } from "@/api/client";
import { drawnNameOf } from "@/chat/reducerTools";
import type { ChatBlock, ToolCallBlock } from "@/chat/types";
import { plain } from "@/components/ToolCard/askParts";
import { PermissionFooter } from "@/components/ToolCard/PermissionFooter";
import { Card } from "@/components/ui/card";
import {
  keepFromAllow,
  lineOf,
  reportNotShown,
  type NotShownPlace,
} from "@/lib/notShownReport";
import type { SessionMetadataSummary } from "@/types/api";

/** Two lines of a phone hold each sentence with a name of this length. */
const LONGEST_NAME = 24;

/** A tool's name as a sentence may say it; nothing for a name that is no text. */
export function nameOf(name: unknown): string {
  if (typeof name !== "string") return "";
  const signs = [...name.trim()];
  const isLong = signs.length > LONGEST_NAME;
  const cut = isLong ? [...signs.slice(0, LONGEST_NAME - 1), "…"] : signs;
  return plain(cut.join(""));
}

export const MESSAGE_NOT_SHOWN = "This message could not be shown.";

export function stepNotShown(name: unknown): string {
  const said = nameOf(name);
  return `This step could not be shown${said && `: ${said}`}.`;
}

export function requestNotShown(name: unknown): string {
  const said = nameOf(name);
  return `This request ${said && `(${said}) `}could not be shown. Say no, and ask the agent what it wanted.`;
}

type WallProps = {
  /** The card's own id: another card in this place is always tried. */
  card: string;
  /** What is drawn: a card that has ended is tried again when this changes. */
  of: unknown;
  /** A card that waits, or a row, stays a sentence once it was one. */
  keeps?: boolean;
  instead: (error: unknown) => ReactNode;
  children: ReactNode;
};
type WallState = Pick<WallProps, "card" | "of"> & {
  lost: { error: unknown } | null;
};

/** An error while a card is drawn ends here, and the sentence stands instead. */
export class NotShownWall extends Component<WallProps, WallState> {
  state: WallState = { card: this.props.card, of: this.props.of, lost: null };

  static getDerivedStateFromError(error: unknown): Partial<WallState> {
    return { lost: { error } };
  }

  // Before the drawing, so that no other card stands a moment as a lost one
  static getDerivedStateFromProps(
    { card, of, keeps }: WallProps,
    last: WallState
  ): Partial<WallState> {
    const isTried = card !== last.card || (of !== last.of && !keeps);
    return { card, of, ...(isTried ? { lost: null } : {}) };
  }

  render(): ReactNode {
    const { lost } = this.state;
    return lost ? this.props.instead(lost.error) : this.props.children;
  }
}

/** React prints each caught error; one of a card without its text, it can quote it. */
export const onCaughtError: RootOptions["onCaughtError"] = (error, info) => {
  const isOfCard = info.errorBoundary instanceof NotShownWall;
  console.error(isOfCard ? lineOf(error) : error);
};

/** Reports a lost card once it stands there; draws what is given. */
export function Lost(props: {
  sessionId: string | null;
  card: string;
  place: NotShownPlace;
  tool?: string;
  error: unknown;
  children?: ReactNode;
}): ReactNode {
  const { sessionId, card, place, tool, error } = props;
  useLayoutEffect(() => {
    reportNotShown({ sessionId, card, place, tool, error });
  }, [sessionId, card, place, tool, error]);
  return props.children;
}

const WARNING = "text-sm text-[var(--app-badge-warning-text)]";

export function LostWords(props: { children?: string }): ReactNode {
  return (
    <div className={`px-1 [overflow-wrap:anywhere] ${WARNING}`}>
      {props.children ?? MESSAGE_NOT_SHOWN}
    </div>
  );
}

export function isWaiting(block: ChatBlock): block is ToolCallBlock {
  try {
    return (
      block.kind === "tool-call" && block.tool.permission?.status === "pending"
    );
  } catch {
    return false;
  }
}

/** Every waiting request below these blocks, at any depth. */
export function waitingIn(blocks: readonly ChatBlock[]): ToolCallBlock[] {
  return blocks.flatMap(block => [
    ...(isWaiting(block) ? [block] : []),
    ...(block?.kind === "tool-call" ? waitingIn(block.children) : []),
  ]);
}

type NotShownProps = {
  api: ApiClient;
  sessionId: string;
  metadata: SessionMetadataSummary | null;
  disabled: boolean;
  onDone: () => void;
  block: ToolCallBlock;
  place: NotShownPlace;
  /** What the wall caught; a card lost before the drawing is reported already. */
  lost?: { error: unknown };
  /** Its steps are gone with it: each request among them has its own No. */
  withNested?: boolean;
};

/** A card that could not be shown: a sentence, and for a request the No alone. */
export function NotShown(props: NotShownProps): ReactNode {
  const { block, sessionId, lost, place, withNested, ...footer } = props;
  const { name, permission } = block.tool;
  const asks = isWaiting(block) ? permission : undefined;
  useLayoutEffect(() => {
    if (asks) keepFromAllow(sessionId, asks);
  }, [sessionId, asks]);
  const time = asks?.createdAt;
  const sentence = (
    <Card className="overflow-hidden px-3 py-2 shadow-sm">
      <div className={`[overflow-wrap:anywhere] ${WARNING}`}>
        {asks ? requestNotShown(drawnNameOf(block.tool)) : stepNotShown(name)}
      </div>
      {asks ? (
        // Another request here is another footer, never this one's press
        <NotShownWall
          key={`${asks.id}@${time}`}
          card={asks.id}
          of={asks.id}
          keeps
          instead={error => (
            <Lost
              sessionId={sessionId}
              card={`${block.id} footer`}
              place="footer"
              error={error}
            />
          )}
        >
          <PermissionFooter
            {...footer}
            sessionId={sessionId}
            // Nothing of the card but what the No needs, so that it can stand
            tool={{
              id: block.tool.id,
              name: nameOf(name),
              state: "pending",
              input: null,
              createdAt: block.createdAt,
              startedAt: null,
              completedAt: null,
              description: null,
              permission: asks,
            }}
            onlyNo
          />
        </NotShownWall>
      ) : null}
    </Card>
  );
  const all = (
    <>
      {sentence}
      {withNested
        ? waitingIn(block.children).map(child => (
            <NotShown
              {...footer}
              key={child.id}
              sessionId={sessionId}
              block={child}
              place={place}
            />
          ))
        : null}
    </>
  );
  if (!lost) return all;
  return (
    <Lost
      sessionId={sessionId}
      card={block.id}
      place={place}
      tool={nameOf(name)}
      error={lost.error}
    >
      {all}
    </Lost>
  );
}
