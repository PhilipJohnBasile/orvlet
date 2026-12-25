// Bounded Local Host receipt for interrupted-turn recovery (specs/interrupted-terminal-scrollback-v153-row-1230.md).
// The terminal service stays the sole owner of the PTYs and live output rings.

import { redactSecretText } from "@orvlet/shared";
import { redactHeaderlessKeyBodies } from "./headerlessKeyRedaction.js";

export { redactHeaderlessKeyBodies } from "./headerlessKeyRedaction.js";
import { tailTerminalLines, terminalTextToLines } from "./terminalOutputBuffer.js";

export const INTERRUPTED_TERMINAL_SNAPSHOT_MAX_TABS = 4;
export const INTERRUPTED_TERMINAL_SNAPSHOT_MAX_LINES = 20;
export const INTERRUPTED_TERMINAL_SNAPSHOT_MAX_CHARS = 4_000;
export const INTERRUPTED_TERMINAL_SNAPSHOT_MAX_LABEL_CHARS = 120;

export interface InterruptedTerminalSnapshotSource {
  terminalId: string;
  workspaceKey: string;
  label?: string;
  createdAt: number;
  lastInputAt?: number;
  output: { snapshot(): { text: string; dropped: boolean } };
}

export interface InterruptedTerminalSnapshotTab {
  terminalId: string;
  label: string;
  outputTail: string;
  truncated: boolean;
}

export interface InterruptedTerminalSnapshot {
  capturedAt: number;
  terminals: InterruptedTerminalSnapshotTab[];
}

function snapshotTab(source: InterruptedTerminalSnapshotSource, ordinal: number): InterruptedTerminalSnapshotTab {
  const snapshot = source.output.snapshot();
  // Redact the whole captured text before any cut (specs/interrupted-terminal-scrollback-v153-row-1230.md):
  // a secret whose start falls before the kept lines (a PEM BEGIN line) is still recognized.
  const visibleLines = redactHeaderlessKeyBodies(
    terminalTextToLines(redactSecretText(terminalTextToLines(snapshot.text).join("\n"))),
  );
  while (visibleLines.length > 0 && !visibleLines[visibleLines.length - 1]!.trim()) visibleLines.pop();
  const selectedLines = visibleLines.slice(-INTERRUPTED_TERMINAL_SNAPSHOT_MAX_LINES);
  // Redact the selected lines again so the character bound can never start inside a value the
  // redactor would match as a whole.
  const redacted = redactSecretText(selectedLines.join("\n"));
  const tail = tailTerminalLines(
    redacted,
    INTERRUPTED_TERMINAL_SNAPSHOT_MAX_LINES,
    INTERRUPTED_TERMINAL_SNAPSHOT_MAX_CHARS,
    snapshot.dropped || visibleLines.length > INTERRUPTED_TERMINAL_SNAPSHOT_MAX_LINES,
  );
  const label = redactSecretText(source.label?.trim() || `Terminal ${ordinal + 1}`).slice(
    0,
    INTERRUPTED_TERMINAL_SNAPSHOT_MAX_LABEL_CHARS,
  );
  return {
    terminalId: source.terminalId,
    label: label || `Terminal ${ordinal + 1}`,
    outputTail: tail.lines.join("\n").slice(-INTERRUPTED_TERMINAL_SNAPSHOT_MAX_CHARS),
    truncated: tail.truncated || redacted.length > INTERRUPTED_TERMINAL_SNAPSHOT_MAX_CHARS,
  };
}

/** Captures recent text for open terminals with this exact workspace identity key. */
export function captureInterruptedTerminalSnapshot(
  sources: readonly InterruptedTerminalSnapshotSource[],
  workspaceKey: string,
  capturedAt = Date.now(),
): InterruptedTerminalSnapshot | null {
  if (!workspaceKey) return null;
  const terminals = sources
    .filter((source) => source.workspaceKey === workspaceKey)
    .sort(
      (left, right) =>
        (right.lastInputAt ?? right.createdAt) - (left.lastInputAt ?? left.createdAt),
    )
    .slice(0, INTERRUPTED_TERMINAL_SNAPSHOT_MAX_TABS)
    .map(snapshotTab)
    .filter((terminal) => terminal.outputTail.length > 0);
  return terminals.length > 0 ? { capturedAt, terminals } : null;
}
