// Drag payload of a terminal tab dropped on the agent pane (row 2686, specs/advanced-terminal-automation.md).
import { readTerminalOutput } from "@/terminal/terminalOutputRegistry.js";

export const TERMINAL_TAB_DRAG_MIME = "application/x-orvlet-terminal-tab";

export interface TerminalTabDragPayload {
  sessionId: string;
  title: string;
}

export function serializeTerminalTabDragPayload(payload: TerminalTabDragPayload): string {
  return JSON.stringify(payload);
}

export function hasTerminalTabDragPayload(dataTransfer: DataTransfer): boolean {
  return Array.from(dataTransfer.types).includes(TERMINAL_TAB_DRAG_MIME);
}

export function readTerminalTabDragPayload(dataTransfer: DataTransfer): TerminalTabDragPayload | null {
  if (!hasTerminalTabDragPayload(dataTransfer)) return null;
  try {
    const parsed: unknown = JSON.parse(dataTransfer.getData(TERMINAL_TAB_DRAG_MIME));
    const record = parsed as Partial<TerminalTabDragPayload> | null;
    if (typeof record?.sessionId !== "string" || record.sessionId === "") return null;
    return { sessionId: record.sessionId, title: typeof record.title === "string" ? record.title : "Terminal" };
  } catch {
    return null;
  }
}

/** The fenced block added to the composer: the terminal's recent output, labelled with its tab title. */
export function buildTerminalContextBlock(payload: TerminalTabDragPayload): string | null {
  const output = readTerminalOutput(payload.sessionId);
  if (output === null || output.trim() === "") return null;
  const fence = output.includes("```") ? "~~~~" : "```";
  return `Terminal output from "${payload.title}":\n\n${fence}text\n${output}\n${fence}\n`;
}

/** Appends a context block to existing composer Markdown, separated by a blank line. */
export function appendContextBlock(markdown: string, block: string): string {
  return markdown.trim() === "" ? block : `${markdown.replace(/\s+$/u, "")}\n\n${block}`;
}
