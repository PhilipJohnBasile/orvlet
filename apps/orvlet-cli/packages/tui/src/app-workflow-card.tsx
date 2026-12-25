// Real-time tool card for CreateWorkflow.
//
// Why not ToolTranscriptPart's detailLines: the tool is a **snapshot at the moment of the event**, while
// A CreateWorkflow run is launched and returns—the tools it launched are still running when it completes.
// The card must be read from the render map (joined by toolCallId); status must come from the run state, not the tool line.
//
// The view is a pure function of props (TUI tests the function component by calling it, not the terminal).
import React from "react";
import type { TuiCopy } from "@orvlet/i18n";
import { palette } from "./app-model.js";
import { DEFAULT_TUI_COPY } from "./app-locale.js";
import { truncateDisplay } from "./app-terminal-width.js";
import type { TuiWorkflowCard } from "./app-workflow-mirror.js";
import type { TuiColor } from "./theme/index.js";

const CARD_DETAIL_INDENT = "  ";
const CARD_LOG_INDENT = "    ";
const MAX_ACTOR_ROWS = 6;
const MAX_RESULT_PREVIEW_WIDTH = 200;

const h = React.createElement as (
  type: React.ElementType | string,
  props?: Record<string, unknown> | null,
  ...children: React.ReactNode[]
) => React.ReactElement;

export function WorkflowRunCardView({
  card,
  copy = DEFAULT_TUI_COPY,
  expanded = false,
  terminalWidth = 100,
}: {
  card: TuiWorkflowCard;
  copy?: TuiCopy;
  expanded?: boolean;
  terminalWidth?: number;
}): React.ReactElement {
  const workflowCopy = copy.transcript.workflow;
  const width = Math.max(20, terminalWidth - CARD_DETAIL_INDENT.length);
  const collapsedLine = workflowCopy.collapsed({
    // Only the server knows the label (cold supplements bring it back); no runId is returned, so there is never a fake name.
    label: card.label ?? card.runId,
    status: workflowStatusLabel(card.status, workflowCopy, card.stopReason),
    nodesSettled: card.nodesSettled,
    nodesTotal: card.nodesTotal,
  });
  const hint = expanded ? workflowCopy.collapseHint : workflowCopy.expandHint;

  return h(
    "box",
    {
      style: {
        backgroundColor: "transparent",
        flexDirection: "column",
        marginTop: 1,
        width: "100%",
      },
    },
    h(
      "text",
      { style: { fg: colorForWorkflowStatus(card.status) } },
      truncateDisplay(`${collapsedLine}  [${hint}]`, terminalWidth),
    ),
    ...(expanded ? expandedDetailNodes(card, workflowCopy, width) : []),
  );
}

function expandedDetailNodes(
  card: TuiWorkflowCard,
  workflowCopy: TuiCopy["transcript"]["workflow"],
  width: number,
): React.ReactElement[] {
  const nodes: React.ReactElement[] = [];

  if (card.usage) {
    nodes.push(
      detailLine("usage", workflowCopy.usage({ spentTokens: card.usage.spentTokens }), width),
    );
  }

  if (card.actors.length > 0) {
    nodes.push(detailLine("actors-title", workflowCopy.actors, width));
    for (const [index, actor] of card.actors.slice(0, MAX_ACTOR_ROWS).entries()) {
      nodes.push(
        h(
          "text",
          { key: `actor-${index}`, style: { fg: palette.muted } },
          truncateDisplay(
            `${CARD_LOG_INDENT}${workflowCopy.actorRow({
              name: actor.name ?? `${actor.siteId}#${actor.ordinal}`,
              status: actor.status,
            })}`,
            width,
          ),
        ),
      );
    }
  }

  if (card.logTail.length > 0) {
    nodes.push(detailLine("log-title", workflowCopy.log, width));
    for (const [index, line] of card.logTail.entries()) {
      nodes.push(
        h(
          "text",
          { key: `log-${index}`, style: { fg: palette.muted } },
          truncateDisplay(`${CARD_LOG_INDENT}${line}`, width),
        ),
      );
    }
  }

  if (card.resultPreview !== undefined) {
    nodes.push(
      detailLine(
        "result",
        workflowCopy.result(truncateDisplay(card.resultPreview, MAX_RESULT_PREVIEW_WIDTH)),
        width,
      ),
    );
  }

  if (card.error !== undefined) {
    nodes.push(
      h(
        "text",
        { key: "error", style: { fg: palette.danger } },
        truncateDisplay(`${CARD_DETAIL_INDENT}${workflowCopy.error(card.error)}`, width),
      ),
    );
  }

  if (card.truncated === true) {
    nodes.push(detailLine("truncated", workflowCopy.truncated, width));
  }

  return nodes;
}

function detailLine(key: string, text: string, width: number): React.ReactElement {
  return h(
    "text",
    { key, style: { fg: palette.muted } },
    truncateDisplay(`${CARD_DETAIL_INDENT}${text}`, width),
  );
}

function workflowStatusLabel(
  status: TuiWorkflowCard["status"],
  workflowCopy: TuiCopy["transcript"]["workflow"],
  stopReason?: TuiWorkflowCard["stopReason"],
): string {
  if (status === "running") return workflowCopy.status.running;
  if (status === "completed") return workflowCopy.status.completed;
  if (status === "errored") return workflowCopy.status.errored;
  // stopped With the reasons:`stopped (model error)`.
  if (status === "stopped") {
    return stopReason === undefined
      ? workflowCopy.status.stopped
      : `${workflowCopy.status.stopped} (${workflowCopy.stopReason[stopReason]})`;
  }
  return workflowCopy.status.pending;
}

function colorForWorkflowStatus(status: TuiWorkflowCard["status"]): TuiColor {
  if (status === "completed") return palette.success;
  // errored The scripture failure ( danger); stopped can be recovered ( muted).
  if (status === "errored") return palette.danger;
  if (status === "running") return palette.accent;
  if (status === "stopped") return palette.muted;
  return palette.warning;
}
