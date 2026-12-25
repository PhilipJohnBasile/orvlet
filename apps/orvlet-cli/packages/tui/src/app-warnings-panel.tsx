// The warnings viewer panel (specs/tui-warnings-viewer.md). Display only.
import React from "react";
import { palette } from "./app-model.js";
import { truncateDisplay } from "./app-terminal-width.js";
import type { TuiWarningsController } from "./app-warnings-controller.js";
import { warningsStatus } from "./app-warnings.js";
import { activeTuiFrameStyle } from "./theme/index.js";

const h = React.createElement as (
  type: React.ElementType | string,
  props?: Record<string, unknown> | null,
  ...children: React.ReactNode[]
) => React.ReactElement;

const VISIBLE_WARNINGS = 6;

export function WarningsPanel({
  warnings,
  contentWidth,
}: {
  warnings: TuiWarningsController;
  contentWidth: number;
}): React.ReactElement | null {
  const viewer = warnings.viewer;
  if (!viewer) {
    const line = warnings.notice ?? (warnings.warnings.length > 0 ? warningsStatus(warnings.warnings.length) : undefined);
    return line ? h("text", { id: "warnings-indicator", style: { fg: palette.warning, flexShrink: 0 } }, line) : null;
  }
  const list = warnings.warnings;
  const selected = Math.max(0, Math.min(viewer.selected, list.length - 1));
  const start = Math.max(0, Math.min(selected - 2, list.length - VISIBLE_WARNINGS));
  const width = Math.max(10, contentWidth - 10);
  const rows: React.ReactElement[] = [];
  list.slice(start, start + VISIBLE_WARNINGS).forEach((warning, offset) => {
    const index = start + offset;
    const expanded = viewer.expanded.includes(warning.id);
    const current = index === selected;
    const marker = `${current ? ">" : " "} ${expanded ? "-" : "+"} `;
    const kept = warning.kept ? " [kept]" : "";
    rows.push(
      h(
        "text",
        { key: `warning-${warning.id}`, style: { fg: current ? palette.accent : palette.text } },
        `${marker}${truncateDisplay(warning.summary, width)}${kept}`,
      ),
    );
    if (expanded) {
      rows.push(
        h("text", { key: `detail-${warning.id}`, style: { fg: palette.muted, wrapMode: "word" } }, `      ${warning.detail}`),
      );
    }
  });
  return h(
    "box",
    {
      id: "warnings-viewer",
      title: ` Warnings (${list.length}) `,
      style: {
        border: true,
        ...activeTuiFrameStyle(),
        borderColor: palette.warning,
        flexDirection: "column",
        flexShrink: 0,
        paddingLeft: 1,
        paddingRight: 1,
      },
    },
    ...rows,
    h("text", { style: { fg: palette.muted } }, "Up/Down choose · Enter expands · K keeps · D dismisses · Esc closes and dismisses the rest"),
  );
}
