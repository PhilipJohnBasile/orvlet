// Orchestrates one native Google Docs / Slides export (specs/google-docs-slides-export.md).
import { createHash } from "node:crypto";
import { compileDocsRequests, compileSlidesRequests, type DocsPlan, type SlidesPlan } from "./compile.js";
import { googleDeckSchema, googleDocumentSchema, type GoogleDeckContent, type GoogleDocumentContent, type GoogleWorkspaceKind } from "./model.js";

export interface GoogleApiRequest { method: "GET" | "POST"; url: string; body?: unknown }
export interface GoogleApiResponse { status: number; body: unknown }
/** Throws on a network failure or timeout; never retries. */
export type GoogleApiTransport = (request: GoogleApiRequest) => Promise<GoogleApiResponse>;

export interface GoogleEndpoints { drive: string; docs: string; slides: string }
export const GOOGLE_ENDPOINTS: GoogleEndpoints = {
  drive: "https://www.googleapis.com/drive/v3",
  docs: "https://docs.googleapis.com/v1",
  slides: "https://slides.googleapis.com/v1",
};
const MIME = { document: "application/vnd.google-apps.document", deck: "application/vnd.google-apps.presentation" } as const;

export type ExportState = "creating" | "created" | "filled" | "verified" | "failed" | "uncertain";
export interface ExportJournalRecord {
  key: string;
  kind: GoogleWorkspaceKind;
  accountId: string;
  identity: string;
  title: string;
  folderId?: string;
  contentHash: string;
  state: ExportState;
  remoteId?: string;
  url?: string;
  at: number;
  note?: string;
}
export interface ExportJournal {
  get(key: string): Promise<ExportJournalRecord | undefined>;
  put(record: ExportJournalRecord): Promise<void>;
  /**
   * Atomic claim of a key: stores `record` only when the stored record's state is exactly `expected`
   * (`undefined`: no record yet) and reports whether it did. The create step uses it so that two
   * callers, including two Host processes sharing one journal file, cannot both begin a create.
   */
  compareAndPut(record: ExportJournalRecord, expected: ExportState | undefined): Promise<boolean>;
}
export class MemoryExportJournal implements ExportJournal {
  readonly records = new Map<string, ExportJournalRecord>();
  async get(key: string) { return this.records.get(key); }
  async put(record: ExportJournalRecord) { this.records.set(record.key, { ...record }); }
  async compareAndPut(record: ExportJournalRecord, expected: ExportState | undefined) {
    if (this.records.get(record.key)?.state !== expected) return false;
    this.records.set(record.key, { ...record });
    return true;
  }
}

// One export per journal key at a time inside this process (the second caller is answered, not queued).
const inFlight = new WeakMap<object, Set<string>>();

export interface ExportOptions {
  kind: GoogleWorkspaceKind;
  content: unknown;
  accountId: string;
  /** Email of the connected account; the Drive `about` answer must match. */
  expectedIdentity: string;
  folderId?: string;
  requestId: string;
  transport: GoogleApiTransport;
  journal: ExportJournal;
  endpoints?: GoogleEndpoints;
  /** Allows a new create after an earlier create whose answer was lost. */
  acknowledgeUncertain?: boolean;
  now?: () => number;
}

export type ExportStatus = "verified" | "inProgress" | "uncertain" | "failed" | "accountMismatch" | "incomplete" | "invalid" | "requestReused";
export interface ExportResult {
  status: ExportStatus;
  message: string;
  remoteId?: string;
  url?: string;
  mismatches?: string[];
}

const asRecord = (value: unknown): Record<string, unknown> | undefined => (value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined);
const asArray = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const str = (value: unknown) => (typeof value === "string" ? value : undefined);

export const exportKey = (accountId: string, requestId: string) => `${accountId}\u0000${requestId}`;

export async function exportToGoogleWorkspace(options: ExportOptions): Promise<ExportResult> {
  if (!/^[A-Za-z0-9._:-]{8,128}$/u.test(options.requestId)) return { status: "invalid", message: "The request id must be 8-128 letters, digits or . _ : -." };
  const key = exportKey(options.accountId, options.requestId);
  let claimed = inFlight.get(options.journal);
  if (!claimed) inFlight.set(options.journal, (claimed = new Set()));
  if (claimed.has(key)) return { status: "inProgress", message: "This export request is already running. Nothing was created by this call; wait for the first call to finish." };
  claimed.add(key);
  try {
    return await runExport(options, key);
  } finally {
    claimed.delete(key);
  }
}

async function runExport(options: ExportOptions, key: string): Promise<ExportResult> {
  const endpoints = options.endpoints ?? GOOGLE_ENDPOINTS;
  const now = options.now ?? Date.now;
  const parsed = options.kind === "document" ? googleDocumentSchema.safeParse(options.content) : googleDeckSchema.safeParse(options.content);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where = issue?.path.length ? `${issue.path.join(".")}: ` : "";
    return { status: "invalid", message: `The content cannot be exported (tables, images and speaker notes are not supported): ${where}${issue?.message ?? "invalid"}` };
  }
  const title = parsed.data.title;
  const contentHash = createHash("sha256").update(JSON.stringify({ kind: options.kind, content: parsed.data, folderId: options.folderId ?? null })).digest("hex");

  let record = await options.journal.get(key);
  if (record && record.contentHash !== contentHash) {
    return { status: "requestReused", message: "This request id was already used for different content or a different destination. Use a new request.", remoteId: record.remoteId };
  }

  const save = async (patch: Partial<ExportJournalRecord>) => {
    record = { ...(record as ExportJournalRecord), ...patch, at: now() };
    await options.journal.put(record);
  };

  // Account isolation: the token must belong to the connected account.
  const about = await attempt(options.transport, { method: "GET", url: `${endpoints.drive}/about?fields=${encodeURIComponent("user(emailAddress)")}` });
  if (!about.ok || about.status !== 200) return { status: "failed", message: `Google did not confirm the signed-in account (${about.ok ? `HTTP ${about.status}` : "network error"}). Nothing was created.` };
  const identity = str(asRecord(asRecord(about.body)?.user)?.emailAddress);
  if (!identity || identity.toLowerCase() !== options.expectedIdentity.trim().toLowerCase()) {
    return { status: "accountMismatch", message: `The authorized Google account is ${identity ?? "unknown"}, not ${options.expectedIdentity}. Nothing was created.` };
  }

  if (record?.state === "verified" && record.remoteId) {
    return { status: "verified", message: "Already exported and verified; nothing was created again.", remoteId: record.remoteId, url: record.url };
  }
  const uncertainMessage = "An earlier create did not return an answer. Check Google Drive for a file named \"" + title + "\" before creating another.";
  if (record && (record.state === "creating" || record.state === "uncertain") && !record.remoteId && !options.acknowledgeUncertain) {
    return { status: "uncertain", message: uncertainMessage };
  }

  if (!record || !record.remoteId) {
    const begun: ExportJournalRecord = { key, kind: options.kind, accountId: options.accountId, identity, title, folderId: options.folderId, contentHash, state: "creating", at: now() };
    // The atomic claim: only the caller whose compare succeeds may create. A lost race, in this
    // process or another one sharing the journal, answers like an unfinished create.
    if (!(await options.journal.compareAndPut(begun, record?.state))) {
      return { status: "uncertain", message: uncertainMessage };
    }
    record = begun;
    const body: Record<string, unknown> = { name: title, mimeType: MIME[options.kind] };
    if (options.folderId) body.parents = [options.folderId];
    const created = await attempt(options.transport, { method: "POST", url: `${endpoints.drive}/files?fields=${encodeURIComponent("id,webViewLink,mimeType")}`, body });
    const id = created.ok ? str(asRecord(created.body)?.id) : undefined;
    if (created.ok && created.status >= 200 && created.status < 300 && id && asRecord(created.body)?.mimeType === MIME[options.kind]) {
      await save({ state: "created", remoteId: id, url: str(asRecord(created.body)?.webViewLink) ?? defaultUrl(options.kind, id) });
    } else if (created.ok && created.status >= 400 && created.status < 500) {
      await save({ state: "failed", note: `HTTP ${created.status}` });
      return { status: "failed", message: `Google refused to create the file (HTTP ${created.status}). Nothing was created; it is safe to retry.` };
    } else {
      await save({ state: "uncertain", note: created.ok ? `HTTP ${created.status}` : "no answer" });
      return { status: "uncertain", message: "Google did not give a usable answer to the create request. A file may exist; check Google Drive. It was not retried." };
    }
  }

  const remoteId = record!.remoteId!;
  const url = record!.url;
  const filled = options.kind === "document"
    ? await fillDocument(options.transport, endpoints, remoteId, parsed.data as GoogleDocumentContent)
    : await fillDeck(options.transport, endpoints, remoteId, parsed.data as GoogleDeckContent);
  if (filled.status === "incomplete") {
    await save({ note: filled.message });
    return { status: "incomplete", message: `${filled.message} The file ${remoteId} was kept; retrying with the same request id resumes without creating another.`, remoteId, url };
  }
  if (filled.status === "mismatch") {
    await save({ state: "filled", note: "readback mismatch" });
    return { status: "incomplete", message: "The file was created but its readback differs from the plan.", remoteId, url, mismatches: filled.mismatches };
  }
  await save({ state: "verified" });
  return { status: "verified", message: "Created as a native editable Google file and verified by readback.", remoteId, url };
}

const defaultUrl = (kind: GoogleWorkspaceKind, id: string) => (kind === "document" ? `https://docs.google.com/document/d/${id}/edit` : `https://docs.google.com/presentation/d/${id}/edit`);

async function attempt(transport: GoogleApiTransport, request: GoogleApiRequest): Promise<{ ok: true; status: number; body: unknown } | { ok: false }> {
  try {
    const response = await transport(request);
    return { ok: true, status: response.status, body: response.body };
  } catch {
    return { ok: false };
  }
}

type FillOutcome = { status: "ok" } | { status: "incomplete"; message: string } | { status: "mismatch"; mismatches: string[] };

// ---- Docs ----------------------------------------------------------------------------------

interface ReadParagraph { text: string; named: string; bullet: boolean; chars: { bold: boolean; italic: boolean; link?: string; mono: boolean }[] }
function readDocument(body: unknown): ReadParagraph[] {
  const paragraphs: ReadParagraph[] = [];
  for (const element of asArray(asRecord(asRecord(body)?.body)?.content)) {
    const paragraph = asRecord(asRecord(element)?.paragraph);
    if (!paragraph) continue;
    let text = "";
    const chars: ReadParagraph["chars"] = [];
    for (const piece of asArray(paragraph.elements)) {
      const run = asRecord(asRecord(piece)?.textRun);
      const content = str(run?.content);
      if (content === undefined) continue;
      const style = asRecord(run?.textStyle) ?? {};
      const entry = {
        bold: style.bold === true,
        italic: style.italic === true,
        link: str(asRecord(style.link)?.url),
        mono: str(asRecord(style.weightedFontFamily)?.fontFamily) === "Courier New",
      };
      for (let i = 0; i < content.length; i += 1) chars.push(entry);
      text += content;
    }
    paragraphs.push({ text, named: str(asRecord(paragraph.paragraphStyle)?.namedStyleType) ?? "NORMAL_TEXT", bullet: asRecord(paragraph.bullet) !== undefined, chars });
  }
  return paragraphs;
}

export function compareDocument(plan: DocsPlan, actual: ReadParagraph[]): string[] {
  const out: string[] = [];
  if (actual.length < plan.paragraphs.length) out.push(`expected ${plan.paragraphs.length} paragraphs, found ${actual.length}`);
  plan.paragraphs.forEach((expected, index) => {
    const got = actual[index];
    if (!got) return;
    if (got.text !== expected.text) out.push(`paragraph ${index + 1} text differs`);
    if (got.named !== expected.namedStyle) out.push(`paragraph ${index + 1} style ${got.named} != ${expected.namedStyle}`);
    if (got.bullet !== (expected.bullet !== undefined)) out.push(`paragraph ${index + 1} bullet ${got.bullet} != ${expected.bullet !== undefined}`);
    for (const { start, end, run } of expected.runs) {
      for (let at = start - expected.start; at < end - expected.start; at += 1) {
        const c = got.chars[at];
        if (!c || c.bold !== (run.bold === true) || c.italic !== (run.italic === true) || c.mono !== (run.code === true) || (c.link ?? undefined) !== run.link) {
          out.push(`paragraph ${index + 1} run "${run.text.slice(0, 20)}" formatting differs`);
          break;
        }
      }
    }
  });
  for (const extra of actual.slice(plan.paragraphs.length)) if (extra.text.replace(/\n/gu, "").length > 0) out.push("unexpected extra text after the planned content");
  return out;
}

async function fillDocument(transport: GoogleApiTransport, endpoints: GoogleEndpoints, id: string, content: GoogleDocumentContent): Promise<FillOutcome> {
  const plan = compileDocsRequests(content);
  const base = `${endpoints.docs}/documents/${encodeURIComponent(id)}`;
  const first = await attempt(transport, { method: "GET", url: base });
  if (!first.ok || first.status !== 200) return { status: "incomplete", message: "The new document could not be read." };
  const existing = readDocument(first.body);
  const empty = existing.every((p) => p.text.replace(/\n/gu, "").length === 0);
  if (empty) {
    const written = await attempt(transport, { method: "POST", url: `${base}:batchUpdate`, body: { requests: plan.requests } });
    if (!written.ok || written.status !== 200) return { status: "incomplete", message: written.ok ? `Writing content failed (HTTP ${written.status}).` : "Writing content got no answer." };
  } else if (compareDocument(plan, existing).length > 0) {
    return { status: "incomplete", message: "The document already has different content; it was not overwritten." };
  }
  const back = await attempt(transport, { method: "GET", url: base });
  if (!back.ok || back.status !== 200) return { status: "incomplete", message: "The document could not be read back." };
  const mismatches = compareDocument(plan, readDocument(back.body));
  return mismatches.length ? { status: "mismatch", mismatches } : { status: "ok" };
}

// ---- Slides --------------------------------------------------------------------------------

interface ReadSlide { objectId: string; title: string; body: string[]; bullets: boolean }
function readDeck(body: unknown): ReadSlide[] {
  return asArray(asRecord(body)?.slides).map((slide) => {
    const s = asRecord(slide) ?? {};
    const out: ReadSlide = { objectId: str(s.objectId) ?? "", title: "", body: [], bullets: false };
    for (const element of asArray(s.pageElements)) {
      const shape = asRecord(asRecord(element)?.shape);
      const type = str(asRecord(shape?.placeholder)?.type);
      const text = asArray(asRecord(shape?.text)?.textElements);
      const content = text.map((t) => str(asRecord(asRecord(t)?.textRun)?.content) ?? "").join("");
      if (type === "TITLE" || type === "CENTERED_TITLE") out.title = content.replace(/\n$/u, "");
      else if (type === "BODY") {
        out.body = content.replace(/\n$/u, "").split("\n");
        out.bullets = text.some((t) => asRecord(asRecord(t)?.paragraphMarker)?.bullet !== undefined);
      }
    }
    return out;
  });
}

export function compareDeck(plan: SlidesPlan, actual: ReadSlide[]): string[] {
  const out: string[] = [];
  if (actual.length !== plan.slides.length) out.push(`expected ${plan.slides.length} slides, found ${actual.length}`);
  plan.slides.forEach((expected, index) => {
    const got = actual[index];
    if (!got) return;
    if (got.title !== expected.title) out.push(`slide ${index + 1} title differs`);
    if (expected.bodyId && (got.body.join("\n") !== expected.body.join("\n") || !got.bullets)) out.push(`slide ${index + 1} body or bullets differ`);
  });
  return out;
}

async function fillDeck(transport: GoogleApiTransport, endpoints: GoogleEndpoints, id: string, content: GoogleDeckContent): Promise<FillOutcome> {
  const base = `${endpoints.slides}/presentations/${encodeURIComponent(id)}`;
  const first = await attempt(transport, { method: "GET", url: base });
  if (!first.ok || first.status !== 200) return { status: "incomplete", message: "The new presentation could not be read." };
  const existing = readDeck(first.body);
  const preview = compileSlidesRequests(content, []);
  const ours = existing.some((s) => s.objectId.startsWith("orv_slide_"));
  if (!ours) {
    const plan = compileSlidesRequests(content, existing.map((s) => s.objectId));
    const written = await attempt(transport, { method: "POST", url: `${base}:batchUpdate`, body: { requests: plan.requests } });
    if (!written.ok || written.status !== 200) return { status: "incomplete", message: written.ok ? `Writing slides failed (HTTP ${written.status}).` : "Writing slides got no answer." };
  }
  const back = await attempt(transport, { method: "GET", url: base });
  if (!back.ok || back.status !== 200) return { status: "incomplete", message: "The presentation could not be read back." };
  const mismatches = compareDeck(preview, readDeck(back.body));
  return mismatches.length ? { status: "mismatch", mismatches } : { status: "ok" };
}

// ---- Real transport ------------------------------------------------------------------------

const ALLOWED_ORIGINS = ["https://www.googleapis.com", "https://docs.googleapis.com", "https://slides.googleapis.com"];
/** Single-attempt HTTPS transport limited to the three Google API origins (plus explicit extras for tests). */
export function createGoogleFetchTransport(getAccessToken: () => Promise<string>, extraOrigins: readonly string[] = [], timeoutMs = 30_000, fetchImpl: typeof fetch = fetch): GoogleApiTransport {
  return async (request) => {
    const origin = new URL(request.url).origin;
    if (!ALLOWED_ORIGINS.includes(origin) && !extraOrigins.includes(origin)) throw new Error(`Refused request to ${origin}.`);
    const token = await getAccessToken();
    const response = await fetchImpl(request.url, {
      method: request.method,
      headers: { authorization: `Bearer ${token}`, ...(request.body === undefined ? {} : { "content-type": "application/json" }) },
      body: request.body === undefined ? undefined : JSON.stringify(request.body),
      signal: AbortSignal.timeout(timeoutMs),
      redirect: "error",
    });
    const text = await response.text();
    let body: unknown = undefined;
    try { body = text ? JSON.parse(text) : undefined; } catch { body = undefined; }
    return { status: response.status, body };
  };
}
