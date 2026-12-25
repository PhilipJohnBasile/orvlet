import type { TuiCopy } from "@orvlet/i18n";
import React from "react";
import type { ContextUsage } from "./app-model.js";
import { DEFAULT_TUI_COPY } from "./app-locale.js";
import { palette } from "./app-model.js";
import { modelDisplayParts } from "./app-model-ref.js";
import { spinnerFrame, useSpinnerFrame } from "./app-motion.js";
import { displayWidth, truncateDisplay } from "./app-terminal-width.js";
import { DEFAULT_TUI_STATUS_LINE, type TuiStatusLineItem } from "./app-preferences.js";
import { activeTuiLook, activeTuiLookChrome, tuiProgressBar, type TuiColor } from "./theme/index.js";
import {
  fitTuiStatusLine,
  tuiStatusLineSegments,
  TUI_STATUS_LINE_SEPARATOR,
  type TuiStatusLineData,
} from "./app-status-line.js";

const h = React.createElement as (
  type: React.ElementType | string,
  props?: Record<string, unknown> | null,
  ...children: React.ReactNode[]
) => React.ReactElement;

const ACTIVE_STATUS_HEIGHT = 1;
const ACTIVE_STATUS_HORIZONTAL_PADDING_WIDTH = 1;
const ACTIVE_STATUS_CONTEXT_SPACER_WIDTH = 1;
const COMPOSER_STATUS_HEIGHT = 1;
const COMPOSER_STATUS_HORIZONTAL_PADDING_WIDTH = 0;
const COMPOSER_STATUS_MIN_METADATA_WIDTH = 8;
const STATUS_MIN_CONTEXT_WIDTH = 4;
const COMPOSER_STATUS_FALLBACK_WIDTH = 80;
const COMPOSER_STATUS_MIN_CONTENT_WIDTH = 8;
const TOKEN_COUNT_KILO = 1_000;
const TOKEN_COUNT_MEGA = TOKEN_COUNT_KILO * TOKEN_COUNT_KILO;
const TOKEN_COUNT_DECIMAL_PLACES = 1;

type InputComposerStatusParts = {
  model: string;
  provider: string;
  thought: string;
};

/** The retro status bar colours (specs/tui-retro-look.md, "Status bar"), or undefined. */
type StatusBarColors = { background: TuiColor; text: TuiColor; accent: TuiColor; warning: TuiColor; muted: TuiColor };
const STATUS_BAR_HINT = "/ commands";
const STATUS_BAR_HINT_GAP = 2;

function retroStatusBar(): StatusBarColors | undefined {
  const look = activeTuiLook();
  if (look.look !== "retro" || !look.colored) return undefined;
  const chrome = activeTuiLookChrome();
  return {
    background: chrome.statusBarBackground,
    text: chrome.statusBarText,
    accent: chrome.statusBarAccent,
    warning: chrome.statusBarWarning,
    muted: chrome.statusBarMuted,
  };
}

function statusSeparator(): string {
  return activeTuiLook().look === "retro" && !activeTuiLook().ascii ? " │ " : TUI_STATUS_LINE_SEPARATOR;
}

/** The right-aligned hint, when the bar has room for it after `usedWidth` cells. */
function statusBarHint(bar: StatusBarColors | undefined, width: number, usedWidth: number): React.ReactNode[] {
  if (!bar || width - usedWidth < displayWidth(STATUS_BAR_HINT) + STATUS_BAR_HINT_GAP) return [];
  return [
    h("box", { key: "bar-spacer", style: { flexGrow: 1, minWidth: 1 } }),
    h("text", { key: "bar-hint", style: { fg: bar.muted, flexShrink: 0 } }, STATUS_BAR_HINT),
  ];
}

export function InputActiveStatus({
  active,
  contentWidth,
  contextUsage,
  copy = DEFAULT_TUI_COPY,
  frameMs,
  frozen = false,
  reasoningHeading,
}: {
  /** The latest reasoning summary heading; shown beside the spinner while the model reasons. */
  reasoningHeading?: string;
  active: boolean;
  contentWidth?: number;
  contextUsage?: ContextUsage;
  copy?: TuiCopy;
  frameMs?: number;
  /** reducedMotion: the spinner holds its first frame. */
  frozen?: boolean;
}): React.ReactElement {
  if (frameMs !== undefined || !active || frozen) {
    return inputActiveStatusRow(copy, active ? spinnerFrame(frameMs ?? 0) : undefined, {
      contentWidth,
      contextUsage,
      reasoningHeading,
    });
  }
  return h(InputActiveStatusContent, { contentWidth, contextUsage, copy, reasoningHeading });
}

function InputActiveStatusContent({
  contentWidth,
  contextUsage,
  copy,
  reasoningHeading,
}: {
  reasoningHeading?: string;
  contentWidth?: number;
  contextUsage?: ContextUsage;
  copy: TuiCopy;
}): React.ReactElement {
  return inputActiveStatusRow(copy, useSpinnerFrame(true), { contentWidth, contextUsage, reasoningHeading });
}

export function InputComposerStatus({
  contentWidth,
  model,
  thoughtLevel,
  statusLine,
  statusLineData,
  statusScript,
}: {
  contentWidth?: number;
  model: string;
  thoughtLevel: string;
  statusLine?: readonly TuiStatusLineItem[];
  statusLineData?: TuiStatusLineData;
  statusScript?: import("./app-status-script.js").TuiStatusScriptDisplay;
}): React.ReactElement {
  if (statusScript?.text !== undefined || statusScript?.error) {
    const fallback = statusLineData
      ? tuiStatusLineSegments(statusLine ?? DEFAULT_TUI_STATUS_LINE, statusLineData).map((item) => item.text).join(TUI_STATUS_LINE_SEPARATOR)
      : `${model} | ${thoughtLevel}`;
    const line = statusScript.error ? `[script: ${statusScript.error}; suspended] ${fallback}` : statusScript.text ?? "";
    const bar = retroStatusBar();
    return h("text", { style: { height: COMPOSER_STATUS_HEIGHT, width: "100%", fg: statusScript.error ? (bar?.warning ?? palette.warning) : (bar?.text ?? palette.muted), ...(bar ? { bg: bar.background } : {}) } }, truncateDisplay(line, composerStatusMetadataWidth(contentWidth)));
  }
  // The default items keep the original model | effort row (specs/tui.md, "Status line").
  if (statusLine && statusLineData && !isDefaultStatusLine(statusLine)) {
    return configuredStatusRow(statusLine, statusLineData, composerStatusMetadataWidth(contentWidth));
  }
  return inputComposerStatusRow({
    contentWidth,
    model,
    thoughtLevel,
  });
}

function isDefaultStatusLine(items: readonly TuiStatusLineItem[]): boolean {
  return items.length === DEFAULT_TUI_STATUS_LINE.length && items.every((item, index) => item === DEFAULT_TUI_STATUS_LINE[index]);
}

/** A segment tone in the active theme; the retro status bar has fewer roles, so success maps to its accent and danger to its warning. */
export function statusToneColor(tone: NonNullable<import("./app-status-line.js").TuiStatusLineSegment["tone"]>, bar: StatusBarColors | undefined): TuiColor {
  if (bar) return tone === "danger" || tone === "warning" ? bar.warning : tone === "muted" ? bar.muted : bar.accent;
  return palette[tone];
}

function configuredStatusRow(
  items: readonly TuiStatusLineItem[],
  data: TuiStatusLineData,
  width: number,
): React.ReactElement {
  const segments = fitTuiStatusLine(tuiStatusLineSegments(items, data), width);
  const bar = retroStatusBar();
  const separator = statusSeparator();
  const children: React.ReactNode[] = [];
  segments.forEach((segment, index) => {
    if (index > 0) children.push(h("text", { key: `sep-${index}`, style: { fg: bar?.muted ?? palette.muted } }, separator));
    const fg = segment.tone ? statusToneColor(segment.tone, bar) : segment.item === "model" ? (bar?.text ?? palette.text) : segment.item === "effort" ? (bar?.warning ?? palette.warning) : (bar?.accent ?? palette.muted);
    children.push(h("text", { key: segment.item, style: { fg } }, segment.text));
  });
  const used = segments.reduce((sum, segment) => sum + displayWidth(segment.text), 0) + displayWidth(separator) * Math.max(0, segments.length - 1);
  return h(
    "box",
    { style: { alignItems: "center", flexDirection: "row", flexShrink: 0, height: COMPOSER_STATUS_HEIGHT, width: "100%", ...(bar ? { backgroundColor: bar.background } : {}) } },
    ...children,
    ...statusBarHint(bar, width, used),
  );
}

function inputActiveStatusRow(
  copy: TuiCopy,
  frame?: string,
  options: { contentWidth?: number; contextUsage?: ContextUsage; reasoningHeading?: string } = {},
): React.ReactElement {
  const activeText = activeStatusText(copy, options.reasoningHeading, options.contentWidth);
  const contextBadge = fitStatusContextBadge(
    inputContextUsageBadge(options.contextUsage, true),
    activeStatusContextBadgeWidth({
      contentWidth: options.contentWidth,
      activeText,
      frame,
    }),
  );
  return h(
    "box",
    {
      style: {
        flexDirection: "row",
        height: ACTIVE_STATUS_HEIGHT,
        paddingLeft: 1,
        width: "100%",
      },
    },
    frame
      ? h(
          "box",
          { style: { flexDirection: "row", flexShrink: 0 } },
          h(
            "text",
            { style: { fg: palette.accent, flexShrink: 0, width: displayWidth(frame) } },
            frame,
          ),
          h("text", { style: { fg: palette.muted } }, " "),
          h("text", { style: { fg: palette.muted } }, activeText),
        )
      : null,
    contextBadge ? h("box", { style: { flexGrow: 1, minWidth: 1 } }) : null,
    contextBadge ? h("text", { style: { fg: palette.muted, flexShrink: 0 } }, contextBadge) : null,
  );
}

function inputComposerStatusRow({
  contentWidth,
  model,
  thoughtLevel,
}: {
  contentWidth?: number;
  model: string;
  thoughtLevel: string;
}): React.ReactElement {
  const width = composerStatusMetadataWidth(contentWidth);
  const parts = inputComposerStatusParts(model, thoughtLevel, width);
  const bar = retroStatusBar();
  const separator = statusSeparator();
  const middle = ` ${parts.provider}${separator}`;
  const used = displayWidth(parts.model) + displayWidth(middle) + displayWidth(parts.thought);
  return h(
    "box",
    {
      style: {
        alignItems: "center",
        flexDirection: "row",
        flexShrink: 0,
        height: COMPOSER_STATUS_HEIGHT,
        width: "100%",
        ...(bar ? { backgroundColor: bar.background } : {}),
      },
    },
    h(
      "box",
      { style: { flexDirection: "row", flexShrink: 1, minWidth: 1 } },
      h("text", { style: { fg: bar?.text ?? palette.text, flexShrink: 1 } }, parts.model),
      h("text", { style: { fg: bar?.accent ?? palette.muted } }, middle),
      h("text", { style: { fg: bar?.warning ?? palette.warning, flexShrink: 0 } }, parts.thought),
    ),
    ...statusBarHint(bar, width, used),
  );
}

function inputComposerStatusParts(
  modelSelection: string,
  thoughtLevel: string,
  maxWidth?: number,
): InputComposerStatusParts {
  const modelParts = modelDisplayParts(modelSelection);
  const thought = thoughtLevel.trim();
  return fitComposerStatusParts(
    {
      ...modelParts,
      thought: thought || "-",
    },
    maxWidth,
  );
}

function inputContextUsageBadge(contextUsage?: ContextUsage, progressBar = false): string | undefined {
  const used = contextUsage?.contextUsed;
  if (!validContextTokenCount(used)) return undefined;

  const usedLabel = formatCompactTokenCount(used);
  const window = contextUsage?.contextWindow;
  if (!validContextWindow(window)) return usedLabel;
  // Retro and plain draw a 10-cell bar (specs/tui-retro-look.md, "Spinner and progress bar").
  const bar = progressBar ? tuiProgressBar(activeTuiLook(), used / window) : undefined;
  if (bar) return `${usedLabel} ${bar}`;

  return `${usedLabel} (${formatComposerPercent(used / window)})`;
}

function composerStatusMetadataWidth(contentWidth?: number): number {
  const rowWidth = normalizeComposerStatusContentWidth(contentWidth);
  return Math.max(
    COMPOSER_STATUS_MIN_METADATA_WIDTH,
    rowWidth - COMPOSER_STATUS_HORIZONTAL_PADDING_WIDTH,
  );
}

/**
 * The text beside the spinner: the live reasoning heading (with the interrupt hint when it fits),
 * or just the interrupt hint (specs/tui-v537-cli-refresh.md, "Reasoning heading in the status row").
 */
export function activeStatusText(copy: TuiCopy, heading: string | undefined, contentWidth?: number): string {
  const hint = copy.input.activeStatusHint;
  if (!heading) return hint;
  const room = normalizeComposerStatusContentWidth(contentWidth) - ACTIVE_STATUS_HORIZONTAL_PADDING_WIDTH - 4;
  const withHint = `${heading} (${hint})`;
  if (displayWidth(withHint) <= room) return withHint;
  return truncateDisplay(heading, Math.max(8, room));
}

function activeStatusContextBadgeWidth({
  contentWidth,
  activeText,
  frame,
}: {
  contentWidth?: number;
  activeText: string;
  frame?: string;
}): number | undefined {
  const rowWidth = normalizeComposerStatusContentWidth(contentWidth);
  const activeHintWidth = frame
    ? displayWidth(frame) + 1 + displayWidth(activeText)
    : 0;
  const activeSpacerWidth = activeHintWidth > 0 ? ACTIVE_STATUS_CONTEXT_SPACER_WIDTH : 0;
  const availableWidth =
    rowWidth - ACTIVE_STATUS_HORIZONTAL_PADDING_WIDTH - activeHintWidth - activeSpacerWidth;
  if (availableWidth < STATUS_MIN_CONTEXT_WIDTH) return undefined;
  return Math.floor(availableWidth);
}

function fitStatusContextBadge(
  contextBadge: string | undefined,
  maxWidth?: number,
): string | undefined {
  if (contextBadge === undefined) return undefined;
  if (maxWidth === undefined || !Number.isFinite(maxWidth)) return contextBadge;
  if (maxWidth < STATUS_MIN_CONTEXT_WIDTH) return undefined;
  return truncateDisplay(contextBadge, Math.floor(maxWidth));
}

function fitComposerStatusParts(
  parts: InputComposerStatusParts,
  maxWidth?: number,
): InputComposerStatusParts {
  if (maxWidth === undefined || !Number.isFinite(maxWidth)) return parts;
  const width = Math.max(1, Math.floor(maxWidth));
  const separatorWidth = displayWidth(" | ");
  const modelProviderGapWidth = 1;
  const thoughtWidth = displayWidth(parts.thought);
  const modelProviderWidth =
    displayWidth(parts.model) + modelProviderGapWidth + displayWidth(parts.provider);

  if (modelProviderWidth + separatorWidth + thoughtWidth <= width) return parts;

  const modelProviderBudget = width - separatorWidth - thoughtWidth;
  if (modelProviderBudget <= 0) {
    return {
      model: "",
      provider: "",
      thought: truncateDisplay(parts.thought, width),
    };
  }

  if (modelProviderBudget <= modelProviderGapWidth) {
    return {
      ...parts,
      model: truncateDisplay(parts.model, modelProviderBudget),
      provider: "",
    };
  }

  const providerBudget = Math.min(
    displayWidth(parts.provider),
    Math.max(1, Math.floor(modelProviderBudget * 0.4)),
  );
  const modelBudget = Math.max(1, modelProviderBudget - providerBudget - modelProviderGapWidth);

  return {
    ...parts,
    model: truncateDisplay(parts.model, modelBudget),
    provider: truncateDisplay(parts.provider, providerBudget),
  };
}

function normalizeComposerStatusContentWidth(contentWidth?: number): number {
  if (contentWidth === undefined || !Number.isFinite(contentWidth)) {
    return COMPOSER_STATUS_FALLBACK_WIDTH;
  }
  return Math.max(COMPOSER_STATUS_MIN_CONTENT_WIDTH, Math.floor(contentWidth));
}

function formatCompactTokenCount(value: number): string {
  if (value < TOKEN_COUNT_KILO) return String(Math.round(value));
  if (value < TOKEN_COUNT_MEGA) return `${formatCompactDecimal(value / TOKEN_COUNT_KILO)}K`;
  return `${formatCompactDecimal(value / TOKEN_COUNT_MEGA)}M`;
}

function formatCompactDecimal(value: number): string {
  return value.toFixed(TOKEN_COUNT_DECIMAL_PLACES).replace(/\.0$/u, "");
}

function formatComposerPercent(value: number): string {
  if (!Number.isFinite(value)) return "-";
  return `${Math.round(value * 100)}%`;
}

function validContextTokenCount(value: number | undefined): value is number {
  return value !== undefined && Number.isFinite(value) && value >= 0;
}

function validContextWindow(value: number | undefined): value is number {
  return validContextTokenCount(value) && value > 0;
}
