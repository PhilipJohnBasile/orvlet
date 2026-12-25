import { WORKSPACE_TEXT_FILE_EDIT_MAX_BYTES } from "@orvlet/shared";
import { applyLineEnding, toEditorText, type FileEditorDraft } from "@/lib/fileEditor.js";

export interface SelectionFilterDraft {
  draft: FileEditorDraft;
  start: number;
  end: number;
  input: string;
}

export function captureFilterSelection(
  draft: FileEditorDraft | undefined,
  text: string,
  start: number,
  end: number,
): SelectionFilterDraft | null {
  if (
    !draft ||
    draft.text !== text ||
    !Number.isInteger(start) ||
    !Number.isInteger(end) ||
    start < 0 ||
    end <= start ||
    end > text.length
  )
    return null;
  return { draft, start, end, input: text.slice(start, end) };
}

/** Object identity rejects edit/undo ABA, reloading and saving while a result is pending. */
export function canReplaceFilterSelection(
  captured: SelectionFilterDraft,
  draft: FileEditorDraft | undefined,
  text: string,
): boolean {
  return (
    captured.draft === draft &&
    text === draft.text &&
    text.slice(captured.start, captured.end) === captured.input
  );
}

export interface SelectionFilterConnection {
  target: string;
  service: object;
}

export function filterReplacementFits(captured: SelectionFilterDraft, stdout: string): boolean {
  const text =
    captured.draft.text.slice(0, captured.start) +
    toEditorText(stdout) +
    captured.draft.text.slice(captured.end);
  return (
    new TextEncoder().encode(applyLineEnding(text, captured.draft.lineEnding)).byteLength <=
    WORKSPACE_TEXT_FILE_EDIT_MAX_BYTES
  );
}
export function isFilterConnectionCurrent(
  admitted: SelectionFilterConnection,
  current: SelectionFilterConnection,
): boolean {
  return admitted.target === current.target && admitted.service === current.service;
}
