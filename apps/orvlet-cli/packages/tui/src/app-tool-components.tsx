import React from "react";
import type { ToolResultDisplayLine, ToolTranscriptPart } from "./app-model.js";
import { ShikiDiffView, diffViewForWidth } from "./app-shiki-diff-view.js";
import { palette } from "./app-model.js";
import { commandOutputLines } from "./app-command-output.js";
import { activeTuiTheme } from "./theme/index.js";
import { areTuiSecretsRevealed, tuiSecretText } from "./app-secret-display.js";
import type { TuiColor } from "./theme/index.js";

const OUTPUT_LINE_INDENT_WIDTH = 4;
const TOOL_DETAIL_INDENT = "  ";
const TOOL_OUTPUT_LINE_INDENT = "    ";

const h = React.createElement as (
  type: React.ElementType | string,
  props?: Record<string, unknown> | null,
  ...children: React.ReactNode[]
) => React.ReactElement;

export function ToolTranscriptPartView({
  part,
  terminalWidth = 100,
}: {
  part: ToolTranscriptPart;
  terminalWidth?: number;
}): React.ReactElement {
  const statusColor = colorForStatus(part.status);
  const title = tuiSecretText(part.title ?? `Tool ${part.toolName} ${part.status}`);
  // Secrets stay masked on screen until `/secrets show` (specs/secret-display-masking.md).
  const detailLines = areTuiSecretsRevealed() && part.revealDetailLines ? part.revealDetailLines : part.detailLines;
  const outputLines = part.output ? restoredOutputLines(tuiSecretText(part.output), terminalWidth) : [];
  // tool rows should align with assistant text; child detail rows carry their own indent.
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
    h("text", { style: { fg: part.title ? palette.muted : statusColor } }, title),
    ...detailLines.map((line, index) =>
      h(
        "text",
        { key: `detail-${index}`, style: { fg: palette.muted } },
        `${TOOL_DETAIL_INDENT}${line}`,
      ),
    ),
    ...(part.resultDisplay
      ? [
          ...(part.resultDisplay.title
            ? [
                h(
                  "text",
                  { key: "result-title", style: { fg: palette.muted } },
                  `${TOOL_DETAIL_INDENT}${tuiSecretText(part.resultDisplay.title)}`,
                ),
              ]
            : []),
          ...resultDisplayNodes(part.resultDisplay, terminalWidth),
        ]
      : []),
    ...(outputLines.length > 0
      ? [
          h(
            "text",
            { key: "output-title", style: { fg: palette.muted } },
            `${TOOL_DETAIL_INDENT}output:`,
          ),
          ...outputLines.map((line, index) =>
            h(
              "text",
              { key: `output-${index}`, style: { fg: palette.muted } },
              `${TOOL_OUTPUT_LINE_INDENT}${line}`,
            ),
          ),
        ]
      : []),
    ...(part.error
      ? [h("text", { key: "error", style: { fg: palette.danger } }, tuiSecretText(part.error))]
      : []),
  );
}

function resultDisplayNodes(
  display: NonNullable<ToolTranscriptPart["resultDisplay"]>,
  terminalWidth: number,
): React.ReactElement[] {
  if (display.structuredPatch?.length) {
    return [
      h(ShikiDiffView, {
        filePath: display.filePath ? tuiSecretText(display.filePath) : undefined,
        key: "result-shiki-diff",
        structuredPatch: display.structuredPatch.map((hunk) => ({
          ...hunk,
          lines: hunk.lines.map((line) => tuiSecretText(line)),
        })),
        terminalWidth,
        truncated: display.truncated,
        view: diffViewForWidth(terminalWidth),
      }),
    ];
  }
  return display.lines.map((line, index) =>
    h(
      "text",
      { key: `result-${index}`, style: styleForDiffLine(line) },
      `${TOOL_DETAIL_INDENT}${tuiSecretText(line.text)}`,
    ),
  );
}

function colorForStatus(status: ToolTranscriptPart["status"]): TuiColor {
  if (status === "completed") return palette.success;
  if (status === "failed") return palette.danger;
  if (status === "running") return palette.accent;
  return palette.warning;
}

function styleForDiffLine(line: ToolResultDisplayLine): Record<string, TuiColor> {
  const theme = activeTuiTheme();
  if (line.tone === "addition") {
    return { bg: theme.diffAddedBg, fg: theme.diffAdded };
  }
  if (line.tone === "deletion") {
    return { bg: theme.diffRemovedBg, fg: theme.diffRemoved };
  }
  return { fg: line.tone === "meta" ? theme.diffLineNumber : theme.diffContext };
}

/** The output under a command, as many lines as the `commandOutput` setting allows (row 1858). */
function restoredOutputLines(output: string, terminalWidth: number): string[] {
  return commandOutputLines(output, Math.max(20, terminalWidth - OUTPUT_LINE_INDENT_WIDTH));
}
