import type { ConversationRow } from "@orvlet/shared/orvlet-protocol-v4";
import { isFileContentWriteToolCall } from "@/lib/toolIdentity.js";

export type MeetingNotesArtifactState = "waiting" | "ready" | "not-ready";

export interface MeetingNotesArtifactExpectation {
  afterRowId: number;
  message: string;
  relativePath: string;
  workspacePath: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readWriteInputPath(input: unknown): string | undefined {
  if (!isRecord(input)) return undefined;
  const value = input.file_path;
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function toolInputPath(row: Extract<ConversationRow, { kind: "toolCall" }>): string | undefined {
  const direct = readWriteInputPath(row.input);
  if (direct) return direct;
  try {
    const parsed: unknown = JSON.parse(row.inputText);
    const fromText = readWriteInputPath(parsed);
    if (fromText) return fromText;
  } catch {
    // An unstructured or malformed input is not evidence that the expected notes file was written.
  }
  return undefined;
}

function outputDisplayPaths(row: Extract<ConversationRow, { kind: "toolCall" }>): readonly string[] | undefined {
  const display = row.output?.display;
  if (!display) return undefined;
  if (display.kind === "file_diff") return [display.filePath];
  if (display.kind === "file_diffs") return display.files.map((file) => file.filePath);
  return [];
}

function normalizeSlashes(value: string): string {
  return value.replaceAll("\\", "/").replace(/\/{2,}/gu, "/").replace(/^\.\//u, "").replace(/\/$/u, "");
}

function isExpectedProjectPath(candidateValue: string, expectation: MeetingNotesArtifactExpectation): boolean {
  const candidate = normalizeSlashes(candidateValue);
  const expected = normalizeSlashes(expectation.relativePath).replace(/^\.\//u, "");
  const workspace = normalizeSlashes(expectation.workspacePath);
  if (!expected.startsWith("meeting-notes/") || expected.split("/").includes("..")) return false;
  if (candidate === expected) return true;
  if (!workspace) return false;
  const prefix = workspace.endsWith("/") ? workspace : `${workspace}/`;
  return candidate.startsWith(prefix) && candidate.slice(prefix.length) === expected;
}

/**
 * Determines whether the matching task turn has actually completed its approved file write.
 * Prompt acceptance alone is never enough to discard the source recording.
 */
export function meetingNotesArtifactState(
  rows: readonly ConversationRow[],
  expectation: MeetingNotesArtifactExpectation,
): MeetingNotesArtifactState {
  const inputRow = rows
    .filter(
      (row): row is Extract<ConversationRow, { kind: "userInput" }> =>
        row.kind === "userInput" && row.origin === "realUser" && row.rowId > expectation.afterRowId && row.text === expectation.message,
    )
    .sort((left, right) => left.rowId - right.rowId)[0];
  if (!inputRow) return "waiting";

  const header = rows.find(
    (row): row is Extract<ConversationRow, { kind: "turnHeader" }> =>
      row.kind === "turnHeader" && row.turnId === inputRow.turnId,
  );
  if (!header) return "waiting";

  const wroteExpectedArtifact = rows.some((row) => {
    if (
      row.kind !== "toolCall" ||
      row.turnId !== inputRow.turnId ||
      row.status !== "success" ||
      !row.output ||
      !isFileContentWriteToolCall(row)
    ) {
      return false;
    }
    const inputPath = toolInputPath(row);
    if (!inputPath || !isExpectedProjectPath(inputPath, expectation)) return false;
    // New-file Writes have no diff display. When a validated result diff is present, it must name
    // the expected artifact too; the row-level `display` union is not the result display contract.
    const displayPaths = outputDisplayPaths(row);
    return displayPaths === undefined || displayPaths.some((path) => isExpectedProjectPath(path, expectation));
  });
  if (header.state === "completedSuccess") return wroteExpectedArtifact ? "ready" : "not-ready";
  if (header.state === "completedInterrupted" || header.state === "failed") return "not-ready";
  return "waiting";
}
