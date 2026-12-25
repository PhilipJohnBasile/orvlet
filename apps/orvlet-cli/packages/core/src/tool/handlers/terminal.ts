import {
  TERMINAL_CLOSE_TOOL_NAME,
  TERMINAL_LIST_TOOL_NAME,
  TERMINAL_READ_TOOL_NAME,
  TERMINAL_START_TOOL_NAME,
  TERMINAL_WRITE_TOOL_NAME,
} from "@orvlet/contracts";
import type { ToolEntry } from "../types.js";
import {
  terminalStartEntry,
  terminalWriteEntry,
  terminalReadEntry,
  terminalCloseEntry,
  terminalListEntry,
} from "./terminal-entries.js";

// ============================================================
// Interactive terminal tools: TerminalStart, TerminalWrite, TerminalRead, TerminalClose, TerminalList
// (specs/interactive-terminals.md)
// ============================================================

export function createTerminalToolEntries(): ToolEntry[] {
  return [terminalStartEntry, terminalWriteEntry, terminalReadEntry, terminalCloseEntry, terminalListEntry];
}

export function isTerminalToolName(name: string): boolean {
  return (
    name === TERMINAL_START_TOOL_NAME ||
    name === TERMINAL_WRITE_TOOL_NAME ||
    name === TERMINAL_READ_TOOL_NAME ||
    name === TERMINAL_CLOSE_TOOL_NAME ||
    name === TERMINAL_LIST_TOOL_NAME
  );
}

// ── Handlers ──

export { TERMINAL_TOOL_TIMEOUT_MS } from "./terminal-policy.js";
export { writeData } from "./terminal-operations.js";
export { formatTerminalModelContent } from "./terminal-operations.js";
export { resolveTerminalWriteRulePolicy } from "./terminal-entries.js";
