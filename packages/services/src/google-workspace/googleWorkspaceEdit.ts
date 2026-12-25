// Edit an existing Google Doc, Sheet or Slides file in place from a selection
// (specs/google-workspace-in-place-edit.md, ledger row 1657). Every request goes to Google's public
// REST APIs with an access token from the user's own OAuth client (the existing Local Host sign-in).
// Nothing is changed until the user approves the exact proposal; each write is revision-checked so
// a concurrent change refuses the stale edit, and the result is read back.
import { createHash } from "node:crypto";
import { tryParseGoogleFileReference, type GoogleFileKind } from "@orvlet/shared";

export interface GoogleEditEndpoints {
  docs: string;
  sheets: string;
  slides: string;
  drive: string;
}

export const GOOGLE_EDIT_ENDPOINTS: GoogleEditEndpoints = {
  docs: "https://docs.googleapis.com/v1",
  sheets: "https://sheets.googleapis.com/v4",
  slides: "https://slides.googleapis.com/v1",
  drive: "https://www.googleapis.com/drive/v3",
};

export const GOOGLE_EDIT_MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
export const GOOGLE_EDIT_MAX_TEXT = 64 * 1024;
export const GOOGLE_EDIT_MAX_CELLS = 5_000;

export type { GoogleFileKind };

export class GoogleEditError extends Error {
  constructor(
    readonly code: "invalid" | "notFound" | "pickerNeeded" | "stale" | "unauthorized" | "http" | "malformed" | "notApproved" | "readbackMismatch",
    message: string,
  ) {
    super(message);
    this.name = "GoogleEditError";
  }
}

/** A docs.google.com link or `kind:id` reference. */
export function parseGoogleFileReference(reference: string): { kind: GoogleFileKind; fileId: string } {
  const parsed = tryParseGoogleFileReference(reference);
  if (!parsed) throw new GoogleEditError("invalid", "Paste a Google Docs, Sheets or Slides link.");
  return parsed;
}

/** What Google's 403/404 for a file means under the drive.file scope. */
export const GOOGLE_PICKER_NEEDED_MESSAGE =
  "Orvlet cannot open this file yet. Open it with Orvlet's file picker (Pick from Google Drive) so Google lets Orvlet use it.";

export interface GoogleEditTransport {
  accessToken(): Promise<string>;
  fetch?: typeof fetch;
  endpoints?: GoogleEditEndpoints;
}

async function call(
  transport: GoogleEditTransport,
  url: string,
  init: { method?: "GET" | "POST"; body?: unknown } = {},
): Promise<Record<string, unknown>> {
  const token = await transport.accessToken();
  const response = await (transport.fetch ?? fetch)(url, {
    method: init.method ?? "GET",
    headers: {
      authorization: `Bearer ${token}`,
      ...(init.body !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    redirect: "error",
    signal: AbortSignal.timeout(30_000),
  });
  const text = await response.text();
  if (Buffer.byteLength(text) > GOOGLE_EDIT_MAX_RESPONSE_BYTES) throw new GoogleEditError("malformed", "Google's response is too large.");
  let body: Record<string, unknown> = {};
  try {
    body = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    throw new GoogleEditError("malformed", "Google returned a response that is not JSON.");
  }
  if (response.status === 401) throw new GoogleEditError("unauthorized", "Google refused the saved sign-in. Sign in again under Settings > Connectors.");
  if (response.status === 403) throw new GoogleEditError("pickerNeeded", GOOGLE_PICKER_NEEDED_MESSAGE);
  if (response.status === 404) throw new GoogleEditError("notFound", GOOGLE_PICKER_NEEDED_MESSAGE);
  if (response.status === 400) {
    const message = String((body.error as { message?: unknown } | undefined)?.message ?? "");
    if (/revision/iu.test(message)) throw new GoogleEditError("stale", "The file changed since it was read. Read it again before editing.");
    throw new GoogleEditError("http", "Google refused the request.");
  }
  if (!response.ok) throw new GoogleEditError("http", `Google answered HTTP ${response.status}.`);
  return body;
}

const endpoints = (transport: GoogleEditTransport) => transport.endpoints ?? GOOGLE_EDIT_ENDPOINTS;
const encode = encodeURIComponent;

/** Drive name and type of a file Orvlet may use (drive.file); 403/404 mean "open it with the file picker". */
export async function readGoogleFileMetadata(transport: GoogleEditTransport, fileId: string): Promise<{ fileId: string; name: string; mimeType: string }> {
  const file = await call(transport, `${endpoints(transport).drive}/files/${encode(fileId)}?fields=${encode("id,name,mimeType")}`);
  if (typeof file.mimeType !== "string") throw new GoogleEditError("malformed", "Google returned no file type.");
  return { fileId, name: String(file.name ?? "").slice(0, 500), mimeType: file.mimeType };
}

// ── Docs ───────────────────────────────────────────────────────────────────────────────────────

export interface DocParagraph {
  /** 0-based paragraph number in the body. */
  paragraph: number;
  startIndex: number;
  endIndex: number;
  /** Text without the trailing newline. */
  text: string;
}

export interface DocSelection {
  kind: "document";
  fileId: string;
  title: string;
  revisionId: string;
  paragraphs: DocParagraph[];
}

export async function readDocSelection(
  transport: GoogleEditTransport,
  fileId: string,
  range?: { from: number; to: number },
): Promise<DocSelection> {
  const doc = await call(transport, `${endpoints(transport).docs}/documents/${encode(fileId)}`);
  const content = ((doc.body as { content?: unknown[] } | undefined)?.content ?? []) as Array<Record<string, unknown>>;
  const paragraphs: DocParagraph[] = [];
  for (const element of content) {
    const paragraph = element.paragraph as { elements?: Array<{ textRun?: { content?: string } }> } | undefined;
    if (!paragraph || typeof element.startIndex !== "number" || typeof element.endIndex !== "number") continue;
    const text = (paragraph.elements ?? []).map((run) => run.textRun?.content ?? "").join("");
    paragraphs.push({ paragraph: paragraphs.length, startIndex: element.startIndex, endIndex: element.endIndex, text: text.replace(/\n$/u, "") });
  }
  if (typeof doc.revisionId !== "string") throw new GoogleEditError("malformed", "Google returned no revision for the document.");
  const selected = range ? paragraphs.filter((item) => item.paragraph >= range.from && item.paragraph <= range.to) : paragraphs;
  return { kind: "document", fileId, title: String(doc.title ?? ""), revisionId: doc.revisionId, paragraphs: selected };
}

// ── Sheets ─────────────────────────────────────────────────────────────────────────────────────

export interface SheetSelection {
  kind: "spreadsheet";
  fileId: string;
  /** A1 range as Google returned it, e.g. `Sheet1!A1:B3`. */
  range: string;
  /** Formulas as written (valueRenderOption FORMULA). */
  values: string[][];
  /** Drive file version; Sheets has no write precondition, so this is checked before writing. */
  version: string;
}

async function driveVersion(transport: GoogleEditTransport, fileId: string): Promise<string> {
  const file = await call(transport, `${endpoints(transport).drive}/files/${encode(fileId)}?fields=version`);
  if (typeof file.version !== "string") throw new GoogleEditError("malformed", "Google returned no file version.");
  return file.version;
}

export async function readSheetSelection(transport: GoogleEditTransport, fileId: string, a1: string): Promise<SheetSelection> {
  if (!/^[^!]{0,100}!?[A-Z]{1,3}\d{0,7}(?::[A-Z]{1,3}\d{0,7})?$/u.test(a1)) throw new GoogleEditError("invalid", "Enter an A1 range such as Sheet1!A1:C10.");
  const version = await driveVersion(transport, fileId);
  const body = await call(
    transport,
    `${endpoints(transport).sheets}/spreadsheets/${encode(fileId)}/values/${encode(a1)}?valueRenderOption=FORMULA`,
  );
  const values = Array.isArray(body.values) ? (body.values as unknown[][]).map((row) => row.map((cell) => String(cell ?? ""))) : [];
  return { kind: "spreadsheet", fileId, range: String(body.range ?? a1), values, version };
}

// ── Slides ─────────────────────────────────────────────────────────────────────────────────────

export interface SlideShapeText {
  slide: number;
  slideId: string;
  objectId: string;
  text: string;
}

export interface SlidesSelection {
  kind: "presentation";
  fileId: string;
  title: string;
  revisionId: string;
  shapes: SlideShapeText[];
}

export async function readSlidesSelection(
  transport: GoogleEditTransport,
  fileId: string,
  slides?: { from: number; to: number },
): Promise<SlidesSelection> {
  const deck = await call(transport, `${endpoints(transport).slides}/presentations/${encode(fileId)}`);
  if (typeof deck.revisionId !== "string") throw new GoogleEditError("malformed", "Google returned no revision for the presentation.");
  const shapes: SlideShapeText[] = [];
  ((deck.slides ?? []) as Array<Record<string, unknown>>).forEach((slide, index) => {
    if (slides && (index < slides.from || index > slides.to)) return;
    for (const element of (slide.pageElements ?? []) as Array<Record<string, unknown>>) {
      const textElements = ((element.shape as { text?: { textElements?: Array<{ textRun?: { content?: string } }> } } | undefined)?.text?.textElements) ?? null;
      if (!textElements) continue;
      const text = textElements.map((item) => item.textRun?.content ?? "").join("").replace(/\n$/u, "");
      shapes.push({ slide: index, slideId: String(slide.objectId), objectId: String(element.objectId), text });
    }
  });
  return { kind: "presentation", fileId, title: String(deck.title ?? ""), revisionId: deck.revisionId, shapes };
}

// ── Proposals and approval ─────────────────────────────────────────────────────────────────────

export interface DiffLine {
  location: string;
  before: string;
  after: string;
}

export interface GoogleEditProposal {
  kind: GoogleFileKind;
  fileId: string;
  /** The revision (Docs/Slides) or Drive version (Sheets) the proposal was made against. */
  basedOn: string;
  diff: DiffLine[];
  /** Exact request body to send after approval. */
  request: Record<string, unknown>;
  /** Expected text after applying, compared on read-back. */
  expected: Record<string, string>;
  digest: string;
}

function finish(proposal: Omit<GoogleEditProposal, "digest">): GoogleEditProposal {
  if (proposal.diff.length === 0) throw new GoogleEditError("invalid", "The proposal changes nothing.");
  const digest = createHash("sha256").update(JSON.stringify([proposal.kind, proposal.fileId, proposal.basedOn, proposal.request])).digest("hex");
  return { ...proposal, digest };
}

function boundedText(text: string): string {
  if (text.includes("\0") || Buffer.byteLength(text) > GOOGLE_EDIT_MAX_TEXT) throw new GoogleEditError("invalid", "The new text is too long.");
  return text;
}

export function proposeDocEdits(selection: DocSelection, edits: Array<{ paragraph: number; text: string }>): GoogleEditProposal {
  const byNumber = new Map(selection.paragraphs.map((item) => [item.paragraph, item]));
  const changes = edits
    .map((edit) => {
      const target = byNumber.get(edit.paragraph);
      if (!target) throw new GoogleEditError("invalid", `Paragraph ${edit.paragraph + 1} is not in the selection.`);
      return { target, text: boundedText(edit.text.replace(/\n+$/u, "")) };
    })
    .filter((change) => change.text !== change.target.text)
    .sort((a, b) => b.target.startIndex - a.target.startIndex);
  const requests: unknown[] = [];
  for (const { target, text } of changes) {
    // Replace the paragraph's text, keeping its trailing newline (and so its paragraph style).
    if (target.endIndex - 1 > target.startIndex) {
      requests.push({ deleteContentRange: { range: { startIndex: target.startIndex, endIndex: target.endIndex - 1 } } });
    }
    if (text) requests.push({ insertText: { location: { index: target.startIndex }, text } });
  }
  return finish({
    kind: "document",
    fileId: selection.fileId,
    basedOn: selection.revisionId,
    diff: changes
      .slice()
      .reverse()
      .map(({ target, text }) => ({ location: `Paragraph ${target.paragraph + 1}`, before: target.text, after: text })),
    request: { requests, writeControl: { requiredRevisionId: selection.revisionId } },
    expected: Object.fromEntries(changes.map(({ target, text }) => [String(target.paragraph), text])),
  });
}

function columnName(index: number): string {
  let name = "";
  for (let value = index + 1; value > 0; value = Math.floor((value - 1) / 26)) name = String.fromCharCode(65 + ((value - 1) % 26)) + name;
  return name;
}

function rangeOrigin(range: string): { sheet: string; column: number; row: number } {
  const match = /^(?:(.*)!)?([A-Z]{1,3})(\d{1,7})/u.exec(range);
  if (!match) throw new GoogleEditError("invalid", "The range has no start cell.");
  const letters = match[2]!;
  let column = 0;
  for (const letter of letters) column = column * 26 + (letter.charCodeAt(0) - 64);
  return { sheet: match[1] ?? "", column: column - 1, row: Number(match[3]) };
}

export function proposeSheetEdits(selection: SheetSelection, values: string[][]): GoogleEditProposal {
  const cells = values.reduce((total, row) => total + row.length, 0);
  if (cells > GOOGLE_EDIT_MAX_CELLS) throw new GoogleEditError("invalid", "Too many cells in one edit.");
  const origin = rangeOrigin(selection.range);
  const diff: DiffLine[] = [];
  values.forEach((row, r) =>
    row.forEach((value, c) => {
      const before = selection.values[r]?.[c] ?? "";
      if (before !== value) diff.push({ location: `${columnName(origin.column + c)}${origin.row + r}`, before, after: boundedText(value) });
    }),
  );
  return finish({
    kind: "spreadsheet",
    fileId: selection.fileId,
    basedOn: selection.version,
    diff,
    request: { valueInputOption: "USER_ENTERED", data: [{ range: selection.range, majorDimension: "ROWS", values }] },
    expected: Object.fromEntries(diff.map((line) => [line.location, line.after])),
  });
}

export function proposeSlidesEdits(selection: SlidesSelection, edits: Array<{ objectId: string; text: string }>): GoogleEditProposal {
  const byId = new Map(selection.shapes.map((shape) => [shape.objectId, shape]));
  const changes = edits
    .map((edit) => {
      const shape = byId.get(edit.objectId);
      if (!shape) throw new GoogleEditError("invalid", "That text box is not in the selected slides.");
      return { shape, text: boundedText(edit.text) };
    })
    .filter((change) => change.text !== change.shape.text);
  const requests: unknown[] = [];
  for (const { shape, text } of changes) {
    if (shape.text) requests.push({ deleteText: { objectId: shape.objectId, textRange: { type: "ALL" } } });
    if (text) requests.push({ insertText: { objectId: shape.objectId, insertionIndex: 0, text } });
  }
  return finish({
    kind: "presentation",
    fileId: selection.fileId,
    basedOn: selection.revisionId,
    diff: changes.map(({ shape, text }) => ({ location: `Slide ${shape.slide + 1} · ${shape.objectId}`, before: shape.text, after: text })),
    request: { requests, writeControl: { requiredRevisionId: selection.revisionId } },
    expected: Object.fromEntries(changes.map(({ shape, text }) => [shape.objectId, text])),
  });
}

export interface GoogleEditResult {
  /** The new revision or version after the edit. */
  revision: string;
  readbackMatches: boolean;
}

/** Applies a proposal only with an approval for exactly this proposal, then reads the result back. */
export async function applyApprovedGoogleEdit(
  transport: GoogleEditTransport,
  proposal: GoogleEditProposal,
  approval: { proposalDigest: string } | null,
): Promise<GoogleEditResult> {
  const recomputed = createHash("sha256").update(JSON.stringify([proposal.kind, proposal.fileId, proposal.basedOn, proposal.request])).digest("hex");
  if (!approval || approval.proposalDigest !== proposal.digest || recomputed !== proposal.digest) {
    throw new GoogleEditError("notApproved", "Approve this edit before it is applied.");
  }
  const base = endpoints(transport);
  if (proposal.kind === "document") {
    const result = await call(transport, `${base.docs}/documents/${encode(proposal.fileId)}:batchUpdate`, { method: "POST", body: proposal.request });
    const read = await readDocSelection(transport, proposal.fileId);
    const byNumber = new Map(read.paragraphs.map((item) => [String(item.paragraph), item.text]));
    const matches = Object.entries(proposal.expected).every(([paragraph, text]) => byNumber.get(paragraph) === text);
    const revision = String((result.writeControl as { requiredRevisionId?: unknown } | undefined)?.requiredRevisionId ?? read.revisionId);
    return { revision, readbackMatches: matches };
  }
  if (proposal.kind === "presentation") {
    const result = await call(transport, `${base.slides}/presentations/${encode(proposal.fileId)}:batchUpdate`, { method: "POST", body: proposal.request });
    const read = await readSlidesSelection(transport, proposal.fileId);
    const byId = new Map(read.shapes.map((shape) => [shape.objectId, shape.text]));
    const matches = Object.entries(proposal.expected).every(([objectId, text]) => byId.get(objectId) === text);
    const revision = String((result.writeControl as { requiredRevisionId?: unknown } | undefined)?.requiredRevisionId ?? read.revisionId);
    return { revision, readbackMatches: matches };
  }
  // Sheets: no write precondition exists, so the Drive version is compared immediately before writing.
  if ((await driveVersion(transport, proposal.fileId)) !== proposal.basedOn) {
    throw new GoogleEditError("stale", "The file changed since it was read. Read it again before editing.");
  }
  await call(transport, `${base.sheets}/spreadsheets/${encode(proposal.fileId)}/values:batchUpdate`, { method: "POST", body: proposal.request });
  const data = (proposal.request.data as Array<{ range: string }>)[0]!;
  const read = await readSheetSelection(transport, proposal.fileId, data.range);
  const origin = rangeOrigin(read.range);
  const matches = Object.entries(proposal.expected).every(([cell, value]) => {
    const target = rangeOrigin(cell);
    return (read.values[target.row - origin.row]?.[target.column - origin.column] ?? "") === value;
  });
  return { revision: read.version, readbackMatches: matches };
}
