// The composer's Google file menu (specs/google-workspace-in-place-edit.md, "In-task file and
// selection"): turns the menu's fields into a selection and the one-line reference for the message.
import {
  GOOGLE_A1_RANGE_PATTERN,
  formatGoogleSelectionReference,
  tryParseGoogleFileReference,
  type GoogleFileReference,
  type GoogleFileSelection,
} from "@orvlet/shared";

export interface GoogleFileMenuFields {
  link: string;
  from: string;
  to: string;
  range: string;
}

export type GoogleFileMenuResult =
  | { ok: true; reference: GoogleFileReference; selection: GoogleFileSelection; text: string }
  | { ok: false; message: string };

function numberRange(from: string, to: string, unit: string): { from: number; to: number } | string | undefined {
  if (!from.trim() && !to.trim()) return undefined;
  const start = Number(from.trim() || to.trim());
  const end = Number(to.trim() || from.trim());
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end < 1) return `Enter ${unit} numbers from 1.`;
  if (start > end) return `The first ${unit} must not come after the last.`;
  return { from: start, to: end };
}

/** Validates the fields and builds the reference line, e.g. `Google Doc <link>, paragraphs 2-4`. */
export function buildGoogleFileReference(fields: GoogleFileMenuFields, name?: string): GoogleFileMenuResult {
  const reference = tryParseGoogleFileReference(fields.link);
  if (!reference) return { ok: false, message: "Paste a Google Docs, Sheets or Slides link." };
  const selection: GoogleFileSelection = {};
  if (reference.kind === "spreadsheet") {
    const range = fields.range.trim();
    if (!range || !GOOGLE_A1_RANGE_PATTERN.test(range)) return { ok: false, message: "Enter an A1 range such as Sheet1!A1:C10." };
    selection.range = range;
  } else {
    const unit = reference.kind === "document" ? "paragraph" : "slide";
    const parsed = numberRange(fields.from, fields.to, unit);
    if (typeof parsed === "string") return { ok: false, message: parsed };
    if (parsed) {
      if (reference.kind === "document") selection.paragraphs = parsed;
      else selection.slides = parsed;
    }
  }
  return { ok: true, reference, selection, text: formatGoogleSelectionReference(reference, selection, name) };
}
