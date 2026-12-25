// Opens a canvas beside the chat without depending on the transcript row being expanded
// (specs/canvases.md, row 2708): the Canvas tool call in the session snapshot names the living
// document, so the pane follows the agent even when the turn's tool calls are collapsed.
import { useEffect, useRef } from "react";
import type { ArtifactOpener } from "@/artifacts/ArtifactOpenerContext.js";
import { parseCanvasView } from "@/lib/canvases.js";
import { joinFilePath } from "@/lib/path.js";

export interface CanvasToolRow {
  kind: string;
  toolName?: string | null;
  toolCallId?: string;
  status?: string;
  output?: { text?: string };
}

export function useCanvasAutoOpen(input: {
  rows: readonly CanvasToolRow[] | undefined;
  taskId: string | null;
  workspacePath: string;
  opener: ArtifactOpener | null;
}): void {
  const { rows, taskId, workspacePath, opener } = input;
  const opened = useRef(new Set<string>());
  useEffect(() => {
    if (!taskId || !opener || !rows) return;
    for (const row of rows) {
      if (row.kind !== "toolCall" || row.toolName !== "Canvas" || row.status !== "success") continue;
      const toolCallId = row.toolCallId;
      if (!toolCallId || opened.current.has(toolCallId)) continue;
      opened.current.add(toolCallId);
      const view = parseCanvasView(row.output?.text);
      if (!view || view.status !== "opened" || !view.path) continue;
      opener.open(
        { kind: "doc", path: joinFilePath(workspacePath, view.path), title: view.title },
        { taskId },
      );
    }
  }, [opener, rows, taskId, workspacePath]);
}
