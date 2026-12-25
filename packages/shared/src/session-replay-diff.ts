// File changes of a replayed edit tool (specs/session-replay.md): from its recorded diff display
// or, failing that, from its input. Pure.
import type { OrvletPersistedToolCall } from "./orvlet-task-types-core.js";
import {
  displayOf,
  EDIT_TOOLS,
  isRecord,
  readString,
  SESSION_REPLAY_LIMITS,
  toolNameOf,
  type SessionReplayDiffFile,
} from "./session-replay-model.js";

function patchLines(hunks: unknown): string[] {
  if (!Array.isArray(hunks)) return [];
  const lines: string[] = [];
  for (const hunk of hunks) {
    if (!isRecord(hunk) || !Array.isArray(hunk.lines)) continue;
    const oldStart = typeof hunk.oldStart === "number" ? hunk.oldStart : 0;
    const oldLines = typeof hunk.oldLines === "number" ? hunk.oldLines : 0;
    const newStart = typeof hunk.newStart === "number" ? hunk.newStart : 0;
    const newLines = typeof hunk.newLines === "number" ? hunk.newLines : 0;
    lines.push(`@@ -${oldStart},${oldLines} +${newStart},${newLines} @@`);
    for (const line of hunk.lines) if (typeof line === "string") lines.push(line);
  }
  return lines;
}

function capDiffFile(file: { path: string; lines: string[]; additions?: number; deletions?: number }): SessionReplayDiffFile {
  const additions = file.additions ?? file.lines.filter((line) => line.startsWith("+")).length;
  const deletions = file.deletions ?? file.lines.filter((line) => line.startsWith("-")).length;
  const max = SESSION_REPLAY_LIMITS.diffLinesPerFile;
  const omitted = Math.max(0, file.lines.length - max);
  return {
    path: file.path,
    additions,
    deletions,
    lines: omitted ? file.lines.slice(0, max) : file.lines,
    ...(omitted ? { omittedLines: omitted } : {}),
  };
}

function splitLines(text: string): string[] {
  if (!text) return [];
  const lines = text.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}

function inputDiff(path: string, oldText: string | null, newText: string): { path: string; lines: string[] } {
  const removed = oldText === null ? [] : splitLines(oldText);
  const added = splitLines(newText);
  return {
    path,
    lines: [
      `@@ -1,${removed.length} +1,${added.length} @@`,
      ...removed.map((line) => `-${line}`),
      ...added.map((line) => `+${line}`),
    ],
  };
}

/** File changes of an edit tool, from its recorded display or, failing that, from its input. */
export function replayDiffFiles(tool: OrvletPersistedToolCall): { files: SessionReplayDiffFile[]; omittedFiles: number } | null {
  if (tool.status === "failed" || tool.status === "denied") return null;
  const display = displayOf(tool);
  const collected: Array<{ path: string; lines: string[]; additions?: number; deletions?: number }> = [];
  let omittedFiles = 0;
  if (display?.kind === "file_diff" && typeof display.filePath === "string") {
    collected.push({
      path: display.filePath,
      lines: patchLines(display.structuredPatch),
      ...(typeof display.additions === "number" ? { additions: display.additions } : {}),
      ...(typeof display.deletions === "number" ? { deletions: display.deletions } : {}),
    });
  } else if (display?.kind === "file_diffs" && Array.isArray(display.files)) {
    for (const file of display.files) {
      if (!isRecord(file) || typeof file.filePath !== "string") continue;
      collected.push({
        path: file.filePath,
        lines: patchLines(file.structuredPatch),
        ...(typeof file.additions === "number" ? { additions: file.additions } : {}),
        ...(typeof file.deletions === "number" ? { deletions: file.deletions } : {}),
      });
    }
    if (typeof display.omittedFiles === "number") omittedFiles += display.omittedFiles;
  } else {
    if (!EDIT_TOOLS.has(toolNameOf(tool).toLowerCase())) return null;
    const input = tool.input;
    const path = readString(input, "file_path") ?? readString(input, "path") ?? readString(input, "notebook_path");
    if (!path || !isRecord(input)) return null;
    if (typeof input.content === "string") collected.push(inputDiff(path, null, input.content));
    else if (typeof input.old_string === "string" && typeof input.new_string === "string") {
      collected.push(inputDiff(path, input.old_string, input.new_string));
    } else if (Array.isArray(input.edits)) {
      const lines: string[] = [];
      for (const edit of input.edits) {
        if (!isRecord(edit) || typeof edit.old_string !== "string" || typeof edit.new_string !== "string") continue;
        lines.push(...inputDiff(path, edit.old_string, edit.new_string).lines);
      }
      if (lines.length) collected.push({ path, lines });
    }
  }
  if (!collected.length) return null;
  const max = SESSION_REPLAY_LIMITS.diffFiles;
  omittedFiles += Math.max(0, collected.length - max);
  return { files: collected.slice(0, max).map(capDiffFile), omittedFiles };
}

