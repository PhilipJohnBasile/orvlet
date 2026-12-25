import React from "react";
import type { TuiCopy } from "@orvlet/i18n";
import type { Message, TextTranscriptPart } from "./app-model.js";
import { displayedAssistantParts } from "./app-assistant-display.js";
import { palette } from "./app-model.js";
import { SizedEmptyTranscriptLogo } from "./app-empty-transcript.js";
import { DEFAULT_TUI_COPY } from "./app-locale.js";
import { MarkdownText } from "./app-markdown.js";
import { ThoughtTranscriptPartView } from "./app-thought-components.js";
import { ToolTranscriptPartView } from "./app-tool-components.js";
import { WorkflowRunCardView } from "./app-workflow-card.js";
import type { TuiWorkflowCard } from "./app-workflow-mirror.js";
import { transcriptMessageId } from "./app-transcript-search.js";
import { createTuiScrollAcceleration } from "./app-scroll-speed.js";
import { RAW_SCROLLBACK_PANE_TEXT } from "./app-raw-transcript.js";
import { activeTuiLook } from "./theme/index.js";

const h = React.createElement as (
  type: React.ElementType | string,
  props?: Record<string, unknown> | null,
  ...children: React.ReactNode[]
) => React.ReactElement;

const USER_MESSAGE_VERTICAL_PADDING = 1;
const MESSAGE_HORIZONTAL_PADDING = 1;

export function ContentPane({
  animateEmptyLogo = false,
  copy = DEFAULT_TUI_COPY,
  expandedWorkflowRunIds,
  emptyText,
  id,
  focused,
  messages,
  raw = false,
  scrollRef,
  scrollSpeed,
  searchMatchRow,
  terminalWidth = 100,
  workflowCardsByToolCallId,
}: {
  /** Mouse-wheel scroll speed multiplier (row 1921, specs/tui-v537-cli-refresh.md). */
  scrollSpeed?: number;
  /** The transcript scroll box, for moving to a search match. */
  scrollRef?: React.Ref<unknown>;
  /** The row of the current transcript search match (specs/tui.md). */
  searchMatchRow?: number;
  /** Raw scrollback mode (specs/tui-v508-terminal-additions.md). */
  raw?: boolean;
  animateEmptyLogo?: boolean;
  copy?: TuiCopy;
  expandedWorkflowRunIds?: ReadonlySet<string>;
  emptyText?: string;
  id?: string;
  focused: boolean;
  messages: Message[];
  terminalWidth?: number;
  workflowCardsByToolCallId?: ReadonlyMap<string, TuiWorkflowCard>;
}): React.ReactElement {
  const scrollAcceleration = React.useMemo(
    () => (scrollSpeed === undefined ? undefined : createTuiScrollAcceleration(scrollSpeed)),
    [scrollSpeed],
  );
  return h(
    "scrollbox",
    {
      id,
      focused,
      ...(scrollRef ? { ref: scrollRef } : {}),
      stickyScroll: true,
      stickyStart: "bottom",
      ...(scrollAcceleration ? { scrollAcceleration } : {}),
      viewportCulling: true,
      style: {
        backgroundColor: palette.background,
        border: false,
        flexGrow: 1,
        marginBottom: 1,
        minHeight: raw ? 1 : 8,
        contentOptions: {
          backgroundColor: palette.background,
          flexDirection: "column",
          padding: 1,
        },
        rootOptions: {
          backgroundColor: palette.background,
        },
        scrollbarOptions: transcriptScrollbarOptions(),
        viewportOptions: {
          backgroundColor: palette.background,
        },
        wrapperOptions: {
          backgroundColor: palette.background,
        },
      },
    },
    ...(raw
      ? [h("text", { key: "raw-scrollback", style: { fg: palette.muted } }, RAW_SCROLLBACK_PANE_TEXT)]
      : messages.length === 0
      ? [
          emptyText
            ? h("text", { key: "empty", style: { fg: palette.muted } }, emptyText)
            : h(SizedEmptyTranscriptLogo, { animated: animateEmptyLogo, key: "empty-transcript-logo" }),
        ]
      : messages.map((message, index) =>
          h(MessageRow, {
            copy,
            expandedWorkflowRunIds,
            index,
            highlighted: index === searchMatchRow,
            key: `${index}-${message.role}`,
            message,
            terminalWidth,
            workflowCardsByToolCallId,
          }),
        )),
  );
}

export function MessageRow({
  copy = DEFAULT_TUI_COPY,
  expandedWorkflowRunIds,
  highlighted = false,
  index,
  message,
  terminalWidth = 100,
  workflowCardsByToolCallId,
}: {
  copy?: TuiCopy;
  expandedWorkflowRunIds?: ReadonlySet<string>;
  /** The current transcript search match. */
  highlighted?: boolean;
  index: number;
  message: Message;
  terminalWidth?: number;
  workflowCardsByToolCallId?: ReadonlyMap<string, TuiWorkflowCard>;
}): React.ReactElement {
  const parts =
    message.role === "agent" && message.displayOverride
      ? displayedAssistantParts(message, message.parts ?? [], (text): TextTranscriptPart => ({ text, type: "text" }))
      : (message.parts ?? []);
  // Message padding (one cell each side) leaves this many columns for text; wider tables become records.
  const markdownWidth = Math.max(20, terminalWidth - MESSAGE_HORIZONTAL_PADDING * 2);
  if (message.role === "timeline") {
    return h("box", { id: transcriptMessageId(index) }, h(CompactTimelineRow, { copy, message, terminalWidth }));
  }
  // speaker labels were visually noisy; only user prompts carry row chrome.
  const isUserMessage = message.role === "user";
  const rowBackground = highlighted
    ? palette.panelAlt
    : isUserMessage
      ? palette.userMessageBackground
      : palette.background;
  const assistantText = message.role === "agent";
  const plainTextColor = message.role === "system" ? palette.warning : palette.text;

  return h(
    "box",
    {
      id: transcriptMessageId(index),
      style: {
        backgroundColor: rowBackground,
        flexDirection: "column",
        marginBottom: 1,
        minHeight: 2,
        paddingLeft: 1,
        paddingRight: 1,
        paddingBottom: isUserMessage ? USER_MESSAGE_VERTICAL_PADDING : 0,
        paddingTop: isUserMessage ? USER_MESSAGE_VERTICAL_PADDING : 0,
        width: "100%",
      },
    },
    ...(assistantText && parts.length === 0
      ? [
          h(MarkdownText, {
            backgroundColor: rowBackground,
            content: message.displayOverride ? (message.displayOverride.text ?? "") : message.content,
            key: "content",
            streaming: message.streaming,
            width: markdownWidth,
          }),
        ]
      : parts.length === 0
        ? [h("text", { key: "content", style: { fg: plainTextColor } }, message.content)]
        : []),
    ...parts.map((part, partIndex) => {
      if (part.type === "tool") {
        // The card join by toolCallId (and GUI buildWorkflowRunByToolCallId In order to render the real-time card:
        // The tools do your own status in CreateWorkflow Up to run It is still flying completed
        // (Tools 1 launch ended run Then back), so the state must read the mirror image, not to read part.status.
        const workflowCard = workflowCardsByToolCallId?.get(part.toolCallId);
        if (workflowCard) {
          return h(WorkflowRunCardView, {
            card: workflowCard,
            copy,
            expanded: expandedWorkflowRunIds?.has(workflowCard.runId) ?? false,
            key: `workflow-${part.toolCallId}`,
            terminalWidth,
          });
        }
        // Unfortunately, the text project has been drawn back today (written but not drawn) run, or the mirror has not yet been supplemented).
        return h(ToolTranscriptPartView, {
          key: `tool-${part.toolCallId}`,
          part,
          terminalWidth,
        });
      }
      if (part.type === "thought") {
        return h(ThoughtTranscriptPartView, {
          copy,
          key: `thought-${partIndex}`,
          part,
        });
      }
      return assistantText && part.format !== "plain"
        ? h(MarkdownText, {
            backgroundColor: rowBackground,
            content: part.text,
            key: `text-${partIndex}`,
            streaming: message.streaming,
            width: markdownWidth,
          })
        : h("text", { key: `text-${partIndex}`, style: { fg: plainTextColor } }, part.text);
    }),
  );
}

function CompactTimelineRow({
  copy,
  message,
  terminalWidth,
}: {
  copy: TuiCopy;
  message: Message;
  terminalWidth: number;
}): React.ReactElement {
  const timeline = message.timeline;
  if (!timeline || timeline.type !== "context_compaction") {
    return h("box", null);
  }
  const compactCopy = copy.transcript.compact;
  const label =
    timeline.status === "started"
      ? compactCopy.started
      : timeline.status === "retrying"
        ? compactCopy.retrying({
            attempt: timeline.attempt ?? 0,
            maxAttempts: timeline.maxAttempts ?? 0,
          })
        : timeline.status === "skipped"
          ? compactCopy.skipped
          : timeline.status === "failed"
            ? compactCopy.failed
            : timeline.status === "interrupted"
              ? compactCopy.interrupted
              : compactCopy.completed;
  const retry =
    timeline.status === "failed" || timeline.status === "interrupted"
      ? compactCopy.retry(timeline.command ?? "/compact")
      : undefined;
  const center = retry ? ` ${label} | ${retry} ` : ` ${label} `;
  const sideWidth = Math.max(4, Math.floor((terminalWidth - center.length - 6) / 2));
  const line = "-".repeat(sideWidth);
  const color =
    timeline.status === "failed"
      ? palette.warning
      : timeline.status === "started"
        ? palette.accent
        : timeline.status === "retrying"
          ? palette.accent
          : palette.muted;

  return h(
    "box",
    {
      style: {
        backgroundColor: palette.background,
        flexDirection: "column",
        marginBottom: 1,
        minHeight: 1,
        paddingLeft: 1,
        paddingRight: 1,
        width: "100%",
      },
    },
    h(
      "text",
      {
        key: "compact-timeline",
        style: { fg: color },
      },
      `${line}${center}${line}`,
    ),
  );
}

/**
 * The transcript scrollbar in the running look (specs/tui-retro-look.md): classic keeps OpenTUI's
 * own colours; retro and NO_COLOR take the look's palette so no foreign colour is painted; plain
 * hides it, because its thumb is drawn with block glyphs (scrolling still works).
 */
function transcriptScrollbarOptions(): Record<string, unknown> {
  const look = activeTuiLook();
  if (look.ascii) return { visible: false };
  if (look.look === "classic" && look.colored) return { showArrows: true };
  return {
    showArrows: true,
    arrowOptions: { foregroundColor: palette.border, backgroundColor: palette.background },
    trackOptions: { foregroundColor: palette.border, backgroundColor: palette.background },
  };
}
