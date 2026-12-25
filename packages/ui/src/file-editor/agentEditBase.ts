// Prior text of a file an agent edited, rebuilt from the diffs its tool calls reported
// (specs/editor-edit-flow-agent-edits.md). Pure; nothing is read or stored here.
import type { ConversationRow } from "@orvlet/shared/orvlet-protocol-v4";

export interface AgentDiffHunk {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: string[];
}

export interface AgentFileDiff {
  toolCallId: string;
  /** Absolute path of the file the call reported. */
  filePath: string;
  hunks: AgentDiffHunk[];
}

/** Tool calls with more files than this are ignored beyond the first ones (the display bounds it too). */
export const AGENT_EDIT_MAX_DIFFS = 200;

function absolute(filePath: string, workspaceRoot: string): string {
  const candidate = filePath.trim();
  if (candidate.startsWith("/") || /^[a-zA-Z]:[\\/]/u.test(candidate)) return candidate;
  return `${workspaceRoot.replace(/\/+$/u, "")}/${candidate.replace(/^\.\//u, "")}`;
}

/**
 * The completed (status "success") file diffs the given rows report, oldest first. A diff the display
 * layer shortened (`truncated`) is dropped whole: the prior text cannot be rebuilt from part of it.
 */
export function collectAgentFileDiffs(
  rows: readonly ConversationRow[],
  workspaceRoot: string,
  /** Only calls that ended at or after this time (ms since the epoch). */
  since = 0,
): AgentFileDiff[] {
  const out: AgentFileDiff[] = [];
  for (const row of rows) {
    if (row.kind !== "toolCall" || row.status !== "success") continue;
    if ((row.endedAt ?? row.startedAt ?? row.createdAt ?? 0) < since) continue;
    const display = row.output?.display;
    if (!display) continue;
    if (display.kind === "file_diff") {
      out.push({
        toolCallId: row.toolCallId,
        filePath: absolute(display.filePath, workspaceRoot),
        hunks: display.truncated ? [] : display.structuredPatch,
      });
    } else if (display.kind === "file_diffs") {
      // A call that omitted files (`omittedFiles`) still reports the shown ones in full.
      for (const file of display.files) {
        out.push({
          toolCallId: row.toolCallId,
          filePath: absolute(file.filePath, workspaceRoot),
          hunks: file.truncated ? [] : file.structuredPatch,
        });
      }
    }
  }
  return out.slice(-AGENT_EDIT_MAX_DIFFS);
}

function reverseOne(lines: string[], hunks: readonly AgentDiffHunk[]): string[] | null {
  let current = lines;
  // Last hunk first, so earlier line numbers stay valid.
  for (const hunk of [...hunks].sort((left, right) => right.newStart - left.newStart)) {
    const newSide: string[] = [];
    const oldSide: string[] = [];
    for (const line of hunk.lines) {
      if (line.startsWith("\\")) continue;
      const mark = line[0];
      const text = line.slice(1);
      if (mark === " ") {
        newSide.push(text);
        oldSide.push(text);
      } else if (mark === "+") newSide.push(text);
      else if (mark === "-") oldSide.push(text);
      else return null;
    }
    if (newSide.length !== hunk.newLines || oldSide.length !== hunk.oldLines) return null;
    const start = hunk.newLines === 0 ? hunk.newStart : hunk.newStart - 1;
    if (start < 0 || start + newSide.length > current.length) return null;
    for (let index = 0; index < newSide.length; index += 1) {
      if (current[start + index] !== newSide[index]) return null;
    }
    current = [...current.slice(0, start), ...oldSide, ...current.slice(start + newSide.length)];
  }
  return current;
}

/**
 * The file's text before `diffs` (one file's calls, oldest first), from its text after all of them.
 * Null when any hunk does not match the text exactly (a later edit, a rename, another writer): the
 * caller must then record nothing rather than guess.
 */
export function reverseApplyAgentDiffs(current: string, diffs: readonly AgentFileDiff[]): string | null {
  if (diffs.length === 0) return null;
  let lines = current.split("\n");
  for (let index = diffs.length - 1; index >= 0; index -= 1) {
    const diff = diffs[index]!;
    if (diff.hunks.length === 0) return null;
    const next = reverseOne(lines, diff.hunks);
    if (!next) return null;
    lines = next;
  }
  return lines.join("\n");
}
