// Google file references for in-place edits (specs/google-workspace-in-place-edit.md, row 1657).
// Pure: shared by the Local Host, the agent tools and the composer's "Google file" menu.

export type GoogleFileKind = "document" | "spreadsheet" | "presentation";

export interface GoogleFileReference {
  kind: GoogleFileKind;
  fileId: string;
}

const LINK = /^https:\/\/docs\.google\.com\/(document|spreadsheets|presentation)\/d\/([A-Za-z0-9_-]{10,200})(?:[/?#].*)?$/u;
const PREFIXED = /^(document|spreadsheet|presentation):([A-Za-z0-9_-]{10,200})$/u;

/** A docs.google.com link or `kind:id` reference; undefined for anything else. */
export function tryParseGoogleFileReference(reference: string): GoogleFileReference | undefined {
  const trimmed = reference.trim();
  const match = LINK.exec(trimmed);
  if (match) {
    const kind: GoogleFileKind = match[1] === "document" ? "document" : match[1] === "spreadsheets" ? "spreadsheet" : "presentation";
    return { kind, fileId: match[2]! };
  }
  const prefixed = PREFIXED.exec(trimmed);
  return prefixed ? { kind: prefixed[1] as GoogleFileKind, fileId: prefixed[2]! } : undefined;
}

export function googleFileLink(reference: GoogleFileReference): string {
  const path = reference.kind === "document" ? "document" : reference.kind === "spreadsheet" ? "spreadsheets" : "presentation";
  return `https://docs.google.com/${path}/d/${reference.fileId}/edit`;
}

export const GOOGLE_FILE_KIND_LABEL: Record<GoogleFileKind, string> = {
  document: "Google Doc",
  spreadsheet: "Google Sheet",
  presentation: "Google Slides",
};

/** Maps a Drive MIME type to the editable kind, or undefined for anything else. */
export function googleFileKindFromMimeType(mimeType: string): GoogleFileKind | undefined {
  if (mimeType === "application/vnd.google-apps.document") return "document";
  if (mimeType === "application/vnd.google-apps.spreadsheet") return "spreadsheet";
  if (mimeType === "application/vnd.google-apps.presentation") return "presentation";
  return undefined;
}

export interface GoogleFileSelection {
  paragraphs?: { from: number; to: number };
  range?: string;
  slides?: { from: number; to: number };
}

/** The one-line reference the composer menu adds to a message, e.g. `Google Doc <link>, paragraphs 2-4`. */
export function formatGoogleSelectionReference(reference: GoogleFileReference, selection: GoogleFileSelection = {}, name?: string): string {
  const parts = [`${GOOGLE_FILE_KIND_LABEL[reference.kind]}${name ? ` "${name.replace(/["\n]/gu, " ").slice(0, 200)}"` : ""} ${googleFileLink(reference)}`];
  if (reference.kind === "document" && selection.paragraphs) parts.push(`paragraphs ${selection.paragraphs.from}-${selection.paragraphs.to}`);
  if (reference.kind === "spreadsheet" && selection.range) parts.push(`range ${selection.range}`);
  if (reference.kind === "presentation" && selection.slides) parts.push(`slides ${selection.slides.from}-${selection.slides.to}`);
  return parts.join(", ");
}

/** An A1 range such as `Sheet1!A1:C10` (the same check the Host applies before reading). */
export const GOOGLE_A1_RANGE_PATTERN = /^[^!]{0,100}!?[A-Z]{1,3}\d{0,7}(?::[A-Z]{1,3}\d{0,7})?$/u;
