// SPDX-License-Identifier: AGPL-3.0-only
import type { ToolCallBlock } from "@/chat/types";
import type { ApiClient } from "@/api/client";
import type { SessionMetadataSummary } from "@/types/api";
import { memo, useEffect, useMemo, useState, type ReactNode } from "react";
import { MCP_ELICITATION_TOOL } from "@hapi/protocol";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { CodeBlock } from "@/components/CodeBlock";
import { MarkdownRenderer } from "@/components/MarkdownRenderer";
import { DiffView } from "@/components/DiffView";
import { bounded, drawnNameOf, maskTexts } from "@/chat/reducerTools";
import { AskedParts } from "@/components/ToolCard/AskedParts";
import { askParts, plain } from "@/components/ToolCard/askParts";
import {
  isWaiting,
  nameOf,
  NotShown,
  NotShownWall,
} from "@/components/ToolCard/NotShown";
import { isKeptFromAllow } from "@/lib/notShownReport";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogTrigger,
} from "@/components/ui/dialog";
import { PermissionFooter } from "@/components/ToolCard/PermissionFooter";
import { AskUserQuestionFooter } from "@/components/ToolCard/AskUserQuestionFooter";
import { ElicitationFooter } from "@/components/ToolCard/ElicitationFooter";
import { isAskUserQuestionToolName } from "@/components/ToolCard/askUserQuestion";
import { showsPermissionFooter as showsPermissionFooterFor } from "@/components/ToolCard/showsPermissionFooter";
import { getToolPresentation } from "@/components/ToolCard/knownTools";
import { useExtensionHost } from "@/ext/host";
import { GenericResultView } from "@/components/ToolCard/views/_results";
import { CardHeaderTrigger } from "@/components/ui/CardHeaderTrigger";

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object";
}

/** What cannot be written out is no word under an Allow (#8047). */
function safeStringify(value: unknown, isAsked: boolean): string {
  try {
    return JSON.stringify(value, null, 2);
  } catch (error) {
    if (isAsked) throw error;
    return String(value);
  }
}

function getInputString(input: unknown, key: string): string | null {
  if (!isObject(input)) return null;
  const value = input[key];
  return typeof value === "string" ? value : null;
}

function getInputStringAny(input: unknown, keys: string[]): string | null {
  for (const key of keys) {
    const value = getInputString(input, key);
    if (value) return value;
  }
  return null;
}

function truncate(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  return text.slice(0, maxLen - 3) + "...";
}

const ELAPSED_INTERVAL_MS = 1000;

function ElapsedView(props: { from: number; active: boolean }) {
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (!props.active) return;
    const id = setInterval(() => setNow(Date.now()), ELAPSED_INTERVAL_MS);
    return () => clearInterval(id);
  }, [props.active]);

  if (!props.active) return null;

  const elapsed = (now - props.from) / 1000;
  if (!Number.isFinite(elapsed)) return null;

  return (
    <span className="font-mono text-xs text-[var(--app-hint)]">
      {elapsed.toFixed(1)}s
    </span>
  );
}

function formatTaskChildLabel(
  child: ToolCallBlock,
  metadata: SessionMetadataSummary | null
): string {
  try {
    const presentation = getToolPresentation({
      toolName: child.tool.name,
      input: child.tool.input,
      result: child.tool.result,
      childrenCount: child.children.length,
      description: child.tool.description,
      metadata,
    });

    if (presentation.subtitle) {
      return truncate(`${presentation.title}: ${presentation.subtitle}`, 140);
    }

    return presentation.title;
  } catch {
    // The step says it in its own place; its Task stands (#8047)
    return nameOf(child.tool.name);
  }
}

function TaskStateIcon(props: { state: ToolCallBlock["tool"]["state"] }) {
  if (props.state === "completed") {
    return <span className="text-emerald-600">✓</span>;
  }
  if (props.state === "error") {
    return <span className="text-red-600">✕</span>;
  }
  if (props.state === "pending") {
    return <span className="text-amber-600">🔐</span>;
  }
  return <span className="text-amber-600 animate-pulse">●</span>;
}

function getTaskSummaryChildren(
  block: ToolCallBlock
): { visible: ToolCallBlock[]; remaining: number } | null {
  if (block.tool.name !== "Task") return null;

  const children = block.children
    .filter((child): child is ToolCallBlock => child.kind === "tool-call")
    .filter(
      child =>
        child.tool.state === "pending" ||
        child.tool.state === "running" ||
        child.tool.state === "completed" ||
        child.tool.state === "error"
    );

  if (children.length === 0) return null;

  const visible = children.slice(-3);
  return { visible, remaining: children.length - visible.length };
}

function renderTaskSummary(
  block: ToolCallBlock,
  metadata: SessionMetadataSummary | null
): ReactNode | null {
  const summary = getTaskSummaryChildren(block);
  if (!summary) return null;

  const visible = summary.visible;
  const remaining = summary.remaining;

  return (
    <div className="flex flex-col gap-1 px-1">
      <div className="flex flex-col gap-1">
        {visible.map(child => (
          <div key={child.id} className="flex items-center gap-2">
            <div className="min-w-0 flex-1 font-mono text-xs text-[var(--app-hint)]">
              <span className="mr-2 inline-block w-4 text-center align-middle">
                <TaskStateIcon state={child.tool.state} />
              </span>
              <span className="align-middle break-all">
                {formatTaskChildLabel(child, metadata)}
              </span>
            </div>
          </div>
        ))}
        {remaining > 0 ? (
          <div className="text-xs text-[var(--app-hint)] italic">
            (+{remaining} more)
          </div>
        ) : null}
      </div>
    </div>
  );
}

function renderEditInput(input: unknown): ReactNode | null {
  if (!isObject(input)) return null;
  const filePath = getInputStringAny(input, ["file_path", "path"]) ?? undefined;
  const oldString = getInputString(input, "old_string");
  const newString = getInputString(input, "new_string");
  if (oldString === null || newString === null) return null;

  return (
    <DiffView oldString={oldString} newString={newString} filePath={filePath} />
  );
}

function renderExitPlanModeInput(input: unknown): ReactNode | null {
  if (!isObject(input)) return null;
  const plan = getInputString(input, "plan");
  if (!plan) return null;
  return <MarkdownRenderer content={plan} />;
}

function renderToolInput(block: ToolCallBlock): ReactNode {
  const toolName = block.tool.name;
  const input = block.tool.input;

  if (
    toolName === "Task" &&
    isObject(input) &&
    typeof input.prompt === "string"
  ) {
    return <MarkdownRenderer content={input.prompt} />;
  }

  if (toolName === "Edit") {
    const diff = renderEditInput(input);
    if (diff) return diff;
  }

  if (toolName === "MultiEdit" && isObject(input)) {
    const filePath =
      getInputStringAny(input, ["file_path", "path"]) ?? undefined;
    const edits = Array.isArray(input.edits) ? input.edits : null;
    if (edits && edits.length > 0) {
      const rendered = edits
        .slice(0, 3)
        .map((edit, idx) => {
          if (!isObject(edit)) return null;
          const oldString = getInputString(edit, "old_string");
          const newString = getInputString(edit, "new_string");
          if (oldString === null || newString === null) return null;
          return (
            <div key={idx}>
              <DiffView
                oldString={oldString}
                newString={newString}
                filePath={filePath}
              />
            </div>
          );
        })
        .filter(Boolean);

      if (rendered.length > 0) {
        return (
          <div className="flex flex-col gap-2">
            {rendered}
            {edits.length > 3 ? (
              <div className="text-xs text-[var(--app-hint)]">
                (+{edits.length - 3} more edits)
              </div>
            ) : null}
          </div>
        );
      }
    }
  }

  if (toolName === "Write" && isObject(input)) {
    const filePath = getInputStringAny(input, ["file_path", "path"]);
    const content = getInputStringAny(input, ["content", "text"]);
    if (filePath && content !== null) {
      return (
        <div className="flex flex-col gap-2">
          <div className="text-xs text-[var(--app-hint)] font-mono break-all">
            {filePath}
          </div>
          <CodeBlock code={content} language="text" />
        </div>
      );
    }
  }

  if (
    toolName === "CodexDiff" &&
    isObject(input) &&
    typeof input.unified_diff === "string"
  ) {
    return <CodeBlock code={input.unified_diff} language="diff" />;
  }

  if (toolName === "ExitPlanMode" || toolName === "exit_plan_mode") {
    const plan = renderExitPlanModeInput(input);
    if (plan) return plan;
  }

  const commandArray =
    isObject(input) && Array.isArray(input.command) ? input.command : null;
  if (
    (toolName === "CodexBash" || toolName === "Bash") &&
    (typeof commandArray?.[0] === "string" || typeof input === "object")
  ) {
    const cmd = Array.isArray(commandArray)
      ? commandArray.filter(part => typeof part === "string").join(" ")
      : getInputStringAny(input, ["command", "cmd"]);
    if (cmd) {
      return <CodeBlock code={cmd} language="bash" />;
    }
  }

  return (
    <CodeBlock code={safeStringify(input, isWaiting(block))} language="json" />
  );
}

function StatusIcon(props: { state: ToolCallBlock["tool"]["state"] }) {
  if (props.state === "completed") {
    return (
      <svg className="h-3 w-3" viewBox="0 0 16 16" fill="none">
        <circle cx="8" cy="8" r="6" stroke="currentColor" strokeWidth="1.5" />
        <path
          d="M5.2 8.3l1.8 1.8 3.8-4"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    );
  }
  if (props.state === "error") {
    return (
      <svg className="h-3 w-3" viewBox="0 0 16 16" fill="none">
        <circle cx="8" cy="8" r="6" stroke="currentColor" strokeWidth="1.5" />
        <path
          d="M5.6 5.6l4.8 4.8M10.4 5.6l-4.8 4.8"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
        />
      </svg>
    );
  }
  if (props.state === "pending") {
    return (
      <svg className="h-3 w-3" viewBox="0 0 16 16" fill="none">
        <rect
          x="4.5"
          y="7"
          width="7"
          height="6"
          rx="1.5"
          stroke="currentColor"
          strokeWidth="1.5"
        />
        <path
          d="M6 7V5.8a2 2 0 0 1 4 0V7"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
        />
      </svg>
    );
  }
  return (
    <svg className="h-3 w-3 animate-spin" viewBox="0 0 24 24" fill="none">
      <circle
        cx="12"
        cy="12"
        r="9"
        stroke="currentColor"
        strokeWidth="2.5"
        opacity="0.25"
      />
      <path
        d="M21 12a9 9 0 0 0-9-9"
        stroke="currentColor"
        strokeWidth="2.5"
        strokeLinecap="round"
        opacity="0.75"
      />
    </svg>
  );
}

function statusColorClass(state: ToolCallBlock["tool"]["state"]): string {
  if (state === "completed") return "text-emerald-600";
  if (state === "error") return "text-red-600";
  if (state === "pending") return "text-amber-600";
  return "text-[var(--app-hint)]";
}

function DetailsIcon() {
  return (
    <svg className="h-4 w-4" viewBox="0 0 16 16" fill="none">
      <path
        d="M6 3l5 5-5 5"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

type ToolCardProps = {
  api: ApiClient;
  sessionId: string;
  metadata: SessionMetadataSummary | null;
  disabled: boolean;
  onDone: () => void;
  block: ToolCallBlock;
  /** A form of its own below the card; a lost card takes it with it (#8047). */
  form?: ReactNode;
};

function ToolCardInner(props: ToolCardProps) {
  const drawnName = drawnNameOf(props.block.tool);
  const flavor = props.metadata?.flavor ?? "claude";
  // A step of another agent has no line of its own (#8160)
  const description = flavor === "claude" ? props.block.tool.description : null;
  const presentation = useMemo(
    () =>
      getToolPresentation({
        toolName: drawnName,
        input: props.block.tool.input,
        result: props.block.tool.result,
        childrenCount: props.block.children.length,
        description,
        metadata: props.metadata,
      }),
    [
      drawnName,
      props.block.tool.input,
      props.block.tool.result,
      props.block.children.length,
      description,
      props.metadata,
    ]
  );

  const toolName = props.block.tool.name;
  const permission = props.block.tool.permission;
  // A question reads as it is sent: a sign that is drawn as nothing, or that
  // turns the writing, stands there as its code (#7963).
  const asSent = permission ? plain : (text: string): string => text;
  const toolTitle = asSent(presentation.title);
  const subtitle = truncate(
    asSent(presentation.subtitle ?? description ?? ""),
    160
  );
  const taskSummary = renderTaskSummary(props.block, props.metadata);
  const runningFrom = props.block.tool.startedAt ?? props.block.tool.createdAt;
  const host = useExtensionHost();
  const showInline = !presentation.minimal && toolName !== "Task";
  const CompactToolView = showInline ? host.getCompactToolView(toolName) : null;
  const FullToolView = host.getFullToolView(toolName);
  // Crash guard (locked contract §6): `host.getResultToolView` returns `null` for
  // unregistered names — including EVERY `mcp__` tool, even with the extension
  // enabled. `<ResultToolView />` renders unguarded below, so a bare `null` would
  // crash React on every mcp__ tool result. The `mcp__` short-circuit + the
  // `?? GenericResultView` fallback stay in core — both moved here verbatim from
  // the pre-migration `getToolResultViewComponent` getter (#1277).
  const ResultToolView = toolName.startsWith("mcp__")
    ? GenericResultView
    : (host.getResultToolView(toolName) ?? GenericResultView);
  const isAskUserQuestion = isAskUserQuestionToolName(toolName);
  const body = !showInline ? "none" : CompactToolView ? "view" : "raw";
  const { input } = props.block.tool;
  const ask = useMemo(() => {
    if (!permission) return null;
    try {
      return askParts({
        toolName,
        input,
        askedKeys: permission.askedKeys,
        pending: permission.status === "pending",
        askedAgain: permission.askedAgain,
        metadata: props.metadata,
        title: toolTitle,
        subtitle,
        body,
      });
    } catch (error) {
      // Nobody says yes to a question whose parts are unknown (#8047)
      if (permission.status === "pending") throw error;
      // A form that nobody foresaw: the card of a step without a question
      return null;
    }
  }, [toolName, input, permission, props.metadata, toolTitle, subtitle, body]);
  const lineBelow = ask?.line ?? subtitle;
  const showsPermissionFooter = showsPermissionFooterFor(props.block);
  const hasBody =
    showInline ||
    taskSummary !== null ||
    showsPermissionFooter ||
    isAskUserQuestion;
  const stateColor = statusColorClass(props.block.tool.state);

  const header = (
    <div className="flex flex-col gap-1">
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0 flex items-center gap-2">
          <div className="shrink-0 flex h-3.5 w-3.5 items-center justify-center text-[var(--app-hint)] leading-none">
            {presentation.icon}
          </div>
          {toolName === MCP_ELICITATION_TOOL ? (
            // An elicitation's title holds the server's name: one line, cut
            // before it can wrap, the whole title on hover and in the details
            // dialog (#6606 round 1, D1). Every other tool keeps its title.
            <CardTitle
              className="min-w-0 truncate text-sm font-medium leading-tight"
              title={typeof toolTitle === "string" ? toolTitle : undefined}
            >
              {toolTitle}
            </CardTitle>
          ) : (
            <CardTitle className="min-w-0 text-sm font-medium leading-tight break-words">
              {toolTitle}
            </CardTitle>
          )}
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <ElapsedView
            from={runningFrom}
            active={props.block.tool.state === "running"}
          />
          <span className={stateColor}>
            <StatusIcon state={props.block.tool.state} />
          </span>
          {(ask ? ask.more : permission?.status === "pending") ? (
            <span className="text-xs text-[var(--app-hint)]">More</span>
          ) : null}
          <span className="text-[var(--app-hint)]">
            <DetailsIcon />
          </span>
        </div>
      </div>

      {lineBelow ? (
        <CardDescription className="font-mono text-xs break-all opacity-80">
          {lineBelow}
        </CardDescription>
      ) : null}
      {ask?.closed.map(({ text, warn }) => (
        <div
          key={text}
          className={
            warn
              ? "overflow-hidden text-ellipsis whitespace-pre text-xs text-[var(--app-badge-warning-text)]"
              : "overflow-hidden text-ellipsis whitespace-pre text-xs text-[var(--app-hint)]"
          }
        >
          {text}
        </div>
      ))}
      {props.block.tool.changedByHook ? (
        <div className="text-xs text-[var(--app-badge-warning-text)]">
          A hook changed this command.
        </div>
      ) : null}
      {permission?.hidesWords ? (
        <div className="text-xs text-[var(--app-badge-warning-text)]">
          A part of this command is hidden here.
        </div>
      ) : null}
    </div>
  );

  return (
    <Card className="overflow-hidden shadow-sm">
      <CardHeader className="p-3 space-y-0">
        <Dialog>
          <DialogTrigger asChild>
            <CardHeaderTrigger>{header}</CardHeaderTrigger>
          </DialogTrigger>
          <DialogContent className="max-w-2xl">
            <DialogHeader>
              <DialogTitle>{toolTitle}</DialogTitle>
              <DialogDescription className="sr-only">
                Full details for this tool call.
              </DialogDescription>
            </DialogHeader>
            {(() => {
              const isAskUserQuestionWithAnswers =
                isAskUserQuestion &&
                permission?.answers &&
                Object.keys(permission.answers).length > 0;
              // Its own view holds the answers, whatever became of the questions
              const box = isAskUserQuestionWithAnswers ? "view" : ask?.box;

              return (
                <div className="mt-3 flex max-h-[75vh] flex-col gap-4 overflow-auto">
                  <div>
                    <div className="mb-1 text-xs font-medium text-[var(--app-hint)]">
                      {isAskUserQuestionWithAnswers
                        ? "Questions & Answers"
                        : "Input"}
                    </div>
                    {ask && box === "note" ? (
                      <div className="text-sm text-[var(--app-hint)]">
                        {ask.note}
                      </div>
                    ) : FullToolView && box === "raw" ? (
                      // Its own view would draw nothing of this input
                      <CodeBlock
                        code={safeStringify(
                          maskTexts(toolName, bounded(input, toolName)),
                          isWaiting(props.block)
                        )}
                        language="json"
                      />
                    ) : FullToolView ? (
                      // A long line without a space breaks, it is never cut
                      <div className="[overflow-wrap:anywhere]">
                        <FullToolView
                          block={props.block}
                          metadata={props.metadata}
                        />
                      </div>
                    ) : (
                      renderToolInput(props.block)
                    )}
                    {permission ? <AskedParts parts={ask} /> : null}
                  </div>
                  {!isAskUserQuestionWithAnswers && (
                    <div>
                      <div className="mb-1 text-xs font-medium text-[var(--app-hint)]">
                        Result
                      </div>
                      <ResultToolView
                        block={props.block}
                        metadata={props.metadata}
                      />
                    </div>
                  )}
                </div>
              );
            })()}
          </DialogContent>
        </Dialog>
      </CardHeader>

      {hasBody ? (
        <CardContent className="px-3 pb-3 pt-0">
          {taskSummary ? <div className="mt-2">{taskSummary}</div> : null}

          {showInline ? (
            CompactToolView ? (
              <div className="mt-3">
                <CompactToolView
                  block={props.block}
                  metadata={props.metadata}
                />
              </div>
            ) : (
              <div className="mt-3 flex flex-col gap-3">
                <div>
                  <div className="mb-1 text-xs font-medium text-[var(--app-hint)]">
                    Input
                  </div>
                  {renderToolInput(props.block)}
                </div>
                <div>
                  <div className="mb-1 text-xs font-medium text-[var(--app-hint)]">
                    Result
                  </div>
                  <ResultToolView
                    block={props.block}
                    metadata={props.metadata}
                  />
                </div>
              </div>
            )
          ) : null}

          {toolName === MCP_ELICITATION_TOOL &&
          permission?.status === "pending" ? (
            // #6606: an MCP server's form or link request has its own card,
            // mounted before the PermissionFooter fallback.
            <ElicitationFooter
              api={props.api}
              sessionId={props.sessionId}
              tool={props.block.tool}
              disabled={props.disabled}
              onDone={props.onDone}
            />
          ) : isAskUserQuestion && permission?.status === "pending" ? (
            <AskUserQuestionFooter
              api={props.api}
              sessionId={props.sessionId}
              tool={props.block.tool}
              disabled={props.disabled}
              onDone={props.onDone}
            />
          ) : isAskUserQuestion &&
            !permission &&
            props.block.tool.state === "running" ? (
            <div className="mt-3">
              {(() => {
                const FallbackView = host.getCompactToolView(toolName);
                return FallbackView ? (
                  <FallbackView block={props.block} metadata={props.metadata} />
                ) : null;
              })()}
              <div className="mt-2 text-xs text-[var(--app-hint)]">
                Type your response in the chat composer below to answer.
              </div>
            </div>
          ) : (
            <PermissionFooter
              api={props.api}
              sessionId={props.sessionId}
              metadata={props.metadata}
              tool={props.block.tool}
              disabled={props.disabled}
              onDone={props.onDone}
            />
          )}
        </CardContent>
      ) : null}
    </Card>
  );
}

/**
 * The one door to a yes: what could not be shown is a sentence, and a waiting
 * request stays one as long as it waits, also when it could be drawn now.
 */
export const ToolCard = memo(function ToolCard(props: ToolCardProps) {
  const { block, sessionId } = props;
  const { notShown, permission } = block.tool;
  if (notShown || isKeptFromAllow(sessionId, permission)) {
    return <NotShown {...props} place="card" />;
  }
  return (
    <NotShownWall
      card={block.id}
      of={block}
      keeps={isWaiting(block)}
      instead={error => <NotShown {...props} place="card" lost={{ error }} />}
    >
      <ToolCardInner {...props} />
      {props.form}
    </NotShownWall>
  );
});
