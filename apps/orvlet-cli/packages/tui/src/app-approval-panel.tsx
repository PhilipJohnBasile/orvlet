import { useTerminalDimensions } from "@mbears/opentui-react";
import React from "react";
import type { ApprovalPrompt } from "./app-model.js";
import { approvalDecisions, palette } from "./app-model.js";
import {
  approvalDecisionLabel,
  approvalPermissionScopes,
  approvalPreviewFullySeen,
  approvalPreviewLines,
  approvalPreviewText,
  approvalRequestDescription,
  approvalScopeLabel,
  type ApprovalPreviewLine,
  type ApprovalPreviewTone,
} from "./app-approval.js";
import { displayWidth, wordWrappedLineCount } from "./app-terminal-width.js";
import { QuestionPanel } from "./app-question-panel.js";
import type { TuiColor } from "./theme/index.js";
import { activeTuiFrameStyle, activeTuiTheme } from "./theme/index.js";

const h = React.createElement as (
  type: React.ElementType | string,
  props?: Record<string, unknown> | null,
  ...children: React.ReactNode[]
) => React.ReactElement;

const APPROVAL_PANEL_CHROME_ROWS = 4;
const APPROVAL_FALLBACK_CONTENT_WIDTH = 80;
const APPROVAL_MIN_CONTENT_WIDTH = 8;
const APPROVAL_FALLBACK_TERMINAL_ROWS = 24;
/** Rows left for the transcript and status line above the panel. */
const APPROVAL_TRANSCRIPT_RESERVE_ROWS = 4;
const APPROVAL_MIN_PREVIEW_ROWS = 3;
const APPROVAL_PAGER_ROWS = 1;

type ApprovalTextRow = {
  bg?: TuiColor;
  fg: TuiColor;
  height: number;
  key: string;
  text: string;
  wrapMode?: "none" | "word";
};

export type ApprovalPreviewRow = { text: string; tone: ApprovalPreviewTone };

export type ApprovalPreviewPage = {
  page: number;
  pageCount: number;
  /** Characters of the preview after this page (newlines not counted). */
  remainingCharacters: number;
  rows: ApprovalPreviewRow[];
};

export function ApprovalPanel({
  approval,
  contentWidth,
}: {
  approval: ApprovalPrompt;
  contentWidth?: number;
}): React.ReactElement {
  const { height: terminalHeight } = useTerminalDimensions();
  if (approval.questionState) {
    return h(QuestionPanel, { state: approval.questionState });
  }

  const rowContentWidth = normalizeApprovalContentWidth(contentWidth);
  const rows = approvalRows(approval, rowContentWidth, terminalHeight);
  const panelHeight =
    APPROVAL_PANEL_CHROME_ROWS + rows.reduce((height, row) => height + row.height, 0);

  return h(
    "box",
    {
      title: `Approval required: ${approval.request.toolName}`,
      style: {
        backgroundColor: palette.panel,
        border: true,
        ...activeTuiFrameStyle(),
        borderColor: palette.warning,
        flexDirection: "column",
        height: panelHeight,
        marginBottom: 1,
        padding: 1,
        width: "100%",
      },
    },
    ...rows.map((row) =>
      h(
        "text",
        {
          key: row.key,
          style: {
            ...(row.bg ? { bg: row.bg } : {}),
            fg: row.fg,
            height: row.height,
            width: "100%",
            wrapMode: row.wrapMode ?? "word",
          },
        },
        row.text,
      ),
    ),
  );
}

function approvalRows(
  approval: ApprovalPrompt,
  contentWidth: number,
  terminalHeight: number | undefined,
): ApprovalTextRow[] {
  const head = [
    approvalTextRow(
      "reason",
      // The description comes from the agent too, so it gets the same cleaning as the preview.
      approvalPreviewText(approvalRequestDescription(approval.request)),
      palette.warning,
      contentWidth,
    ),
  ];
  for (const [index, scope] of approvalPermissionScopes(approval.request).entries()) {
    head.push(
      approvalTextRow(
        `scope-${index}`,
        approvalScopeLabel(scope, approval.request, contentWidth),
        palette.muted,
        contentWidth,
      ),
    );
  }

  // The choice rows depend on the page count, so size the budget with their longest labels.
  const choiceRowsForBudget = approval.denyReason
    ? denyReasonRows(approval.denyReason.buffer, contentWidth)
    : choiceRows(approval, contentWidth, true);
  const help = approvalTextRow(
    "help",
    approval.denyReason ? DENY_REASON_HELP : APPROVAL_HELP_PAGED,
    palette.muted,
    contentWidth,
  );
  const fixedRows =
    APPROVAL_PANEL_CHROME_ROWS +
    sumHeights(head) +
    sumHeights(choiceRowsForBudget) +
    help.height +
    APPROVAL_PAGER_ROWS;
  const terminalRows =
    terminalHeight !== undefined && Number.isFinite(terminalHeight) && terminalHeight > 0
      ? Math.floor(terminalHeight)
      : APPROVAL_FALLBACK_TERMINAL_ROWS;
  const budget = Math.max(
    APPROVAL_MIN_PREVIEW_ROWS,
    terminalRows - fixedRows - APPROVAL_TRANSCRIPT_RESERVE_ROWS,
  );
  const preview = pagePreviewRows(
    cachedPreviewRows(approval.request, contentWidth),
    budget,
    approval.previewPage ?? 0,
  );
  // Read by the key handler: Allow waits until the last page has been on screen.
  approval.previewLayout.pageCount = preview.pageCount;

  const rows = [...head];
  for (const [index, row] of preview.rows.entries()) {
    const style = previewRowStyle(row.tone);
    rows.push({
      ...style,
      height: 1,
      key: `preview-${index}`,
      text: row.text,
      wrapMode: "none",
    });
  }
  if (preview.pageCount > 1) {
    rows.push(approvalTextRow("pager", previewPagerText(preview), palette.warning, contentWidth));
  }
  if (approval.denyReason) {
    rows.push(...denyReasonRows(approval.denyReason.buffer, contentWidth), help);
    return rows;
  }
  rows.push(
    ...choiceRows(approval, contentWidth, !approvalPreviewFullySeen(approval)),
    preview.pageCount > 1
      ? help
      : approvalTextRow("help", APPROVAL_HELP, palette.muted, contentWidth),
  );
  return rows;
}

const APPROVAL_HELP = "Up/Down choose, Enter confirms, Esc denies";
const APPROVAL_HELP_PAGED = "Up/Down choose, Enter confirms, e shows more, Esc denies";
const DENY_REASON_HELP = "Type why. Enter denies and sends it to the agent, Esc goes back.";

function denyReasonRows(buffer: string, contentWidth: number): ApprovalTextRow[] {
  return [
    approvalTextRow("deny-reason-title", "Deny and tell the agent why", palette.text, contentWidth),
    approvalTextRow("deny-reason-input", `Reason: ${buffer}_`, palette.accent, contentWidth),
  ];
}

function choiceRows(
  approval: ApprovalPrompt,
  contentWidth: number,
  allowBlocked: boolean,
): ApprovalTextRow[] {
  return approvalDecisions.map((decision) => {
    const blocked = allowBlocked && (decision === "allow_once" || decision === "allow_project");
    return approvalTextRow(
      decision,
      `${approval.selectedDecision === decision ? ">" : " "} ${approvalDecisionLabel(decision)}${
        blocked ? ALLOW_BLOCKED_SUFFIX : ""
      }`,
      approval.selectedDecision === decision ? palette.accent : blocked ? palette.muted : palette.text,
      contentWidth,
    );
  });
}

const ALLOW_BLOCKED_SUFFIX = " (press e to read the rest first)";

function previewPagerText(preview: ApprovalPreviewPage): string {
  const part = `Part ${preview.page + 1} of ${preview.pageCount}`;
  if (preview.remainingCharacters > 0) {
    const noun = preview.remainingCharacters === 1 ? "character" : "characters";
    return preview.page === 0
      ? `${preview.remainingCharacters} more ${noun}, press e to view the rest (${part})`
      : `${part}: ${preview.remainingCharacters} more ${noun}, press e for the next part`;
  }
  return `${part}, the end. Press e to go back to the start`;
}

function previewRowStyle(tone: ApprovalPreviewTone): { bg?: TuiColor; fg: TuiColor } {
  if (tone === "addition" || tone === "deletion") {
    const theme = activeTuiTheme();
    return tone === "addition"
      ? { bg: theme.diffAddedBg, fg: theme.diffAdded }
      : { bg: theme.diffRemovedBg, fg: theme.diffRemoved };
  }
  return { fg: tone === "meta" ? palette.text : palette.muted };
}

function previewMarker(tone: ApprovalPreviewTone): string {
  if (tone === "addition") return "+ ";
  if (tone === "deletion") return "- ";
  return "";
}

function sumHeights(rows: ApprovalTextRow[]): number {
  return rows.reduce((height, row) => height + row.height, 0);
}

/**
 * Laid-out preview rows per request and content width. The request object stays the same while the
 * prompt is open (paging, choosing and typing a deny reason only spread the prompt), so a keypress
 * reuses the rows instead of cleaning and wrapping the whole input again.
 */
const previewRowsCache = new WeakMap<object, Map<number, ApprovalPreviewRow[]>>();

function cachedPreviewRows(request: ApprovalPrompt["request"], contentWidth: number): ApprovalPreviewRow[] {
  let byWidth = previewRowsCache.get(request);
  if (!byWidth) {
    byWidth = new Map();
    previewRowsCache.set(request, byWidth);
  }
  let rows = byWidth.get(contentWidth);
  if (!rows) {
    rows = layoutPreviewRows(approvalPreviewLines(request), contentWidth);
    byWidth.set(contentWidth, rows);
  }
  return rows;
}

/** Lays the preview out in rows no wider than `contentWidth`. */
export function layoutPreviewRows(lines: ApprovalPreviewLine[], contentWidth: number): ApprovalPreviewRow[] {
  const rows: ApprovalPreviewRow[] = [];
  for (const line of lines) {
    for (const text of wrapPreviewRow(`${previewMarker(line.tone)}${line.text}`, contentWidth)) {
      rows.push({ text, tone: line.tone });
    }
  }
  return rows;
}

/**
 * Lays the preview out in rows no wider than `contentWidth` and returns the requested page of at
 * most `budget` rows. When everything fits in the budget plus the pager row, there is one page.
 */
export function approvalPreviewPage(
  lines: ApprovalPreviewLine[],
  contentWidth: number,
  budget: number,
  requestedPage: number,
): ApprovalPreviewPage {
  return pagePreviewRows(layoutPreviewRows(lines, contentWidth), budget, requestedPage);
}

function pagePreviewRows(rows: ApprovalPreviewRow[], budget: number, requestedPage: number): ApprovalPreviewPage {
  const pageSize = Math.max(1, Math.floor(budget));
  if (rows.length <= pageSize + APPROVAL_PAGER_ROWS) {
    return { page: 0, pageCount: 1, remainingCharacters: 0, rows };
  }
  const pageCount = Math.ceil(rows.length / pageSize);
  const page = Math.min(Math.max(0, Math.floor(requestedPage)), pageCount - 1);
  const end = (page + 1) * pageSize;
  let remainingCharacters = 0;
  for (let index = end; index < rows.length; index += 1) remainingCharacters += [...(rows[index]?.text ?? "")].length;
  return { page, pageCount, remainingCharacters, rows: rows.slice(page * pageSize, end) };
}

/**
 * Word-wraps one line into rows of at most `width` cells, keeping every character (a break falls
 * after a space when there is one, otherwise inside the word). Linear in the line's length: one
 * index walks the characters, the space search never goes back past the row's start, and only the
 * emitted row is copied.
 */
export function wrapPreviewRow(text: string, width: number): string[] {
  const limit = Math.max(1, Math.floor(width));
  const chars = [...text];
  if (chars.length === 0) return [""];
  const rows: string[] = [];
  let start = 0;
  while (start < chars.length) {
    let cells = 0;
    let end = start;
    while (end < chars.length) {
      const cellWidth = displayWidth(chars[end] ?? "");
      if (end > start && cells + cellWidth > limit) break;
      cells += cellWidth;
      end += 1;
    }
    if (end < chars.length) {
      let space = end - 1;
      while (space > start && chars[space] !== " ") space -= 1;
      if (space > start) end = space + 1;
    }
    rows.push(chars.slice(start, end).join(""));
    start = end;
  }
  return rows;
}

function approvalTextRow(
  key: string,
  text: string,
  fg: TuiColor,
  contentWidth: number,
): ApprovalTextRow {
  return {
    fg,
    height: wordWrappedLineCount(text, contentWidth),
    key,
    text,
  };
}

function normalizeApprovalContentWidth(contentWidth: number | undefined): number {
  if (contentWidth === undefined || !Number.isFinite(contentWidth)) {
    return APPROVAL_FALLBACK_CONTENT_WIDTH;
  }
  return Math.max(APPROVAL_MIN_CONTENT_WIDTH, Math.floor(contentWidth));
}
