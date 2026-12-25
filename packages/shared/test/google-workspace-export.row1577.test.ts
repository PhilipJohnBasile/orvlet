// Run with: pnpm exec tsx --test packages/shared/test/google-workspace-export.row1577.test.ts
// Direct Google Docs/Slides export (specs/google-docs-slides-export.md) against a local fake of the
// Drive, Docs and Slides REST surfaces reached through the real HTTPS-fetch transport code.
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, test } from "node:test";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileExportJournal, ExportJournalUnreadableError, MemoryExportJournal, compileDocsRequests, createGoogleFetchTransport, exportToGoogleWorkspace, googleDocumentSchema, type ExportOptions, type GoogleEndpoints } from "../src/google-workspace-export/index.js";

interface FakeDoc { kind: "document"; name: string; parents: string[]; text: string; paras: { start: number; named: string; bullet: boolean }[]; styles: Map<number, Record<string, unknown>> }
interface FakeDeck { kind: "deck"; name: string; parents: string[]; slides: { id: string; title: string; body: string; bullets: boolean }[] }
type FakeFile = FakeDoc | FakeDeck;

class FakeGoogle {
  files = new Map<string, FakeFile>();
  creates = 0;
  identity = "owner@example.com";
  failCreateOnce: "drop" | "500" | "403" | undefined;
  failBatchOnce = false;
  server!: Server;
  base = "";
  async start() {
    this.server = createServer((req, res) => void this.handle(req, res));
    await new Promise<void>((r) => this.server.listen(0, "127.0.0.1", r));
    this.base = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }
  stop() { this.server.closeAllConnections(); this.server.close(); }
  get endpoints(): GoogleEndpoints { return { drive: `${this.base}/drive/v3`, docs: `${this.base}/docs/v1`, slides: `${this.base}/slides/v1` }; }
  private async handle(req: IncomingMessage, res: import("node:http").ServerResponse) {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : undefined;
    const url = new URL(req.url ?? "/", this.base);
    const send = (status: number, value: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(value)); };
    if (req.headers.authorization !== "Bearer test-token") return send(401, {});
    const p = url.pathname;
    if (p === "/drive/v3/about") return send(200, { user: { emailAddress: this.identity } });
    if (p === "/drive/v3/files" && req.method === "POST") {
      if (this.failCreateOnce === "403") { this.failCreateOnce = undefined; return send(403, { error: "denied" }); }
      const id = `file${++this.creates}`;
      const kind = body.mimeType === "application/vnd.google-apps.document" ? "document" : "deck";
      this.files.set(id, kind === "document"
        ? { kind, name: body.name, parents: body.parents ?? [], text: "\n", paras: [{ start: 1, named: "NORMAL_TEXT", bullet: false }], styles: new Map() }
        : { kind, name: body.name, parents: body.parents ?? [], slides: [{ id: "p", title: "", body: "", bullets: false }] });
      if (this.failCreateOnce === "drop") { this.failCreateOnce = undefined; return void res.socket?.destroy(); }
      if (this.failCreateOnce === "500") { this.failCreateOnce = undefined; return send(500, {}); }
      return send(200, { id, mimeType: body.mimeType, webViewLink: `https://docs.google.com/${kind}/d/${id}/edit` });
    }
    const doc = /^\/docs\/v1\/documents\/([^:]+)(:batchUpdate)?$/u.exec(p);
    if (doc) {
      const file = this.files.get(doc[1]!);
      if (!file || file.kind !== "document") return send(404, {});
      if (doc[2]) {
        if (this.failBatchOnce) { this.failBatchOnce = false; return send(503, {}); }
        applyDocs(file, body.requests);
        return send(200, {});
      }
      return send(200, renderDoc(file));
    }
    const deck = /^\/slides\/v1\/presentations\/([^:]+)(:batchUpdate)?$/u.exec(p);
    if (deck) {
      const file = this.files.get(deck[1]!);
      if (!file || file.kind !== "deck") return send(404, {});
      if (deck[2]) { applySlides(file, body.requests); return send(200, {}); }
      return send(200, renderDeck(file));
    }
    send(404, {});
  }
}

function applyDocs(file: FakeDoc, requests: any[]) {
  for (const r of requests) {
    if (r.insertText) {
      const at = r.insertText.location.index - 1;
      file.text = file.text.slice(0, at) + r.insertText.text + file.text.slice(at);
      file.paras = [];
      let start = 1;
      for (const line of file.text.split(/(?<=\n)/u)) { file.paras.push({ start, named: "NORMAL_TEXT", bullet: false }); start += line.length; }
    } else if (r.updateParagraphStyle) {
      for (const p of file.paras) if (p.start >= r.updateParagraphStyle.range.startIndex && p.start < r.updateParagraphStyle.range.endIndex) p.named = r.updateParagraphStyle.paragraphStyle.namedStyleType;
    } else if (r.updateTextStyle) {
      for (let i = r.updateTextStyle.range.startIndex; i < r.updateTextStyle.range.endIndex; i += 1) file.styles.set(i, Object.assign({}, file.styles.get(i), r.updateTextStyle.textStyle));
    } else if (r.createParagraphBullets) {
      for (const p of file.paras) if (p.start >= r.createParagraphBullets.range.startIndex && p.start < r.createParagraphBullets.range.endIndex) p.bullet = true;
    } else throw new Error("unsupported request " + Object.keys(r)[0]);
  }
}
function renderDoc(file: FakeDoc) {
  const content: unknown[] = [{ sectionBreak: {} }];
  const lines = file.text.split(/(?<=\n)/u);
  lines.forEach((line, i) => {
    const para = file.paras[i]!;
    const elements: unknown[] = [];
    let cur = "", curStyle = "", curObj: Record<string, unknown> = {};
    const flush = () => { if (cur) elements.push({ textRun: { content: cur, textStyle: curObj } }); cur = ""; };
    for (let k = 0; k < line.length; k += 1) {
      const style = file.styles.get(para.start + k) ?? {};
      const sig = JSON.stringify(style);
      if (sig !== curStyle) { flush(); curStyle = sig; curObj = style; }
      cur += line[k];
    }
    flush();
    content.push({ paragraph: { elements, paragraphStyle: { namedStyleType: para.named }, ...(para.bullet ? { bullet: { listId: "l" } } : {}) } });
  });
  return { documentId: "x", body: { content } };
}
function applySlides(file: FakeDeck, requests: any[]) {
  for (const r of requests) {
    if (r.createSlide) file.slides.splice(r.createSlide.insertionIndex, 0, { id: r.createSlide.objectId, title: "", body: "", bullets: false });
    else if (r.insertText) {
      const id: string = r.insertText.objectId;
      const slide = file.slides.find((s) => id.startsWith(s.id + "_"));
      if (!slide) throw new Error("no slide for " + id);
      if (id.endsWith("_title")) slide.title = r.insertText.text; else slide.body = r.insertText.text;
    } else if (r.createParagraphBullets) {
      const slide = file.slides.find((s) => (r.createParagraphBullets.objectId as string).startsWith(s.id + "_"));
      if (slide) slide.bullets = true;
    } else if (r.updateTextStyle) { /* styling accepted */ }
    else if (r.deleteObject) file.slides = file.slides.filter((s) => s.id !== r.deleteObject.objectId);
    else throw new Error("unsupported request " + Object.keys(r)[0]);
  }
}
function renderDeck(file: FakeDeck) {
  const shape = (type: string, text: string, bullet: boolean) => ({
    shape: { placeholder: { type }, text: { textElements: [...(bullet ? [{ paragraphMarker: { bullet: { listId: "l" } } }] : []), { textRun: { content: text + "\n" } }] } },
  });
  return { slides: file.slides.map((s) => ({ objectId: s.id, pageElements: s.id === "p" ? [] : [shape("TITLE", s.title, false), ...(s.body ? [shape("BODY", s.body, s.bullets)] : [])] })) };
}

let fake: FakeGoogle;
beforeEach(async () => { fake = new FakeGoogle(); await fake.start(); });
afterEach(() => fake.stop());

const doc = {
  title: "Quarterly review",
  blocks: [
    { type: "heading", level: 1, runs: [{ text: "Summary" }] },
    { type: "paragraph", runs: [{ text: "Revenue " }, { text: "grew 12%", bold: true }, { text: " — see " }, { text: "the report", link: "https://example.com/report" }, { text: ". Grüße 😀." }] },
    { type: "list", items: [[{ text: "First" }], [{ text: "Second", italic: true }]] },
    { type: "list", ordered: true, items: [[{ text: "Step one" }], [{ text: "run()", code: true }]] },
  ],
};
const deck = {
  title: "Board deck",
  slides: [
    { title: [{ text: "Plan" }], body: [[{ text: "Ship it" }], [{ text: "Measure", bold: true }]] },
    { title: [{ text: "Thanks" }] },
  ],
};

const options = (over: Partial<ExportOptions> = {}): ExportOptions => ({
  kind: "document",
  content: doc,
  accountId: "acct1",
  expectedIdentity: "owner@example.com",
  requestId: "req-0000001",
  transport: createGoogleFetchTransport(async () => "test-token", [fake.base]),
  journal: new MemoryExportJournal(),
  endpoints: fake.endpoints,
  ...over,
});

test("document: native Google Doc is created in the folder, filled and verified by readback", async () => {
  const result = await exportToGoogleWorkspace(options({ folderId: "folderA" }));
  assert.equal(result.status, "verified", JSON.stringify(result));
  const file = fake.files.get(result.remoteId!) as FakeDoc;
  assert.deepEqual(file.parents, ["folderA"]);
  assert.equal(file.name, "Quarterly review");
  assert.equal(fake.creates, 1);
  assert.equal(file.text.startsWith("Summary\nRevenue grew 12%"), true);
});

test("deck: native Google Slides deck has the planned slides, bullets, and the default blank slide is removed", async () => {
  const result = await exportToGoogleWorkspace(options({ kind: "deck", content: deck }));
  assert.equal(result.status, "verified", JSON.stringify(result));
  const file = fake.files.get(result.remoteId!) as FakeDeck;
  assert.deepEqual(file.slides.map((s) => s.title), ["Plan", "Thanks"]);
  assert.equal(file.slides[0]!.body, "Ship it\nMeasure");
});

test("repeating a verified request reuses the file: no second create", async () => {
  const o = options();
  const first = await exportToGoogleWorkspace(o);
  const second = await exportToGoogleWorkspace(o);
  assert.equal(second.status, "verified");
  assert.equal(second.remoteId, first.remoteId);
  assert.equal(fake.creates, 1);
});

test("a dropped create answer is uncertain, is not retried, and needs explicit acknowledgement", async () => {
  fake.failCreateOnce = "drop";
  const o = options();
  const first = await exportToGoogleWorkspace(o);
  assert.equal(first.status, "uncertain");
  assert.equal(fake.creates, 1);
  const again = await exportToGoogleWorkspace(o);
  assert.equal(again.status, "uncertain");
  assert.equal(fake.creates, 1, "no hidden retry");
  const acknowledged = await exportToGoogleWorkspace({ ...o, acknowledgeUncertain: true });
  assert.equal(acknowledged.status, "verified");
  assert.equal(fake.creates, 2);
});

test("HTTP 5xx on create is uncertain; a definite 403 is failed and safe to retry", async () => {
  fake.failCreateOnce = "500";
  const o = options();
  assert.equal((await exportToGoogleWorkspace(o)).status, "uncertain");
  fake.failCreateOnce = "403";
  const o2 = options({ requestId: "req-0000002" });
  assert.equal((await exportToGoogleWorkspace(o2)).status, "failed");
  assert.equal((await exportToGoogleWorkspace(o2)).status, "verified");
});

test("a failed content write keeps the created file and resumes into the same file", async () => {
  fake.failBatchOnce = true;
  const o = options();
  const first = await exportToGoogleWorkspace(o);
  assert.equal(first.status, "incomplete");
  assert.ok(first.remoteId);
  const resumed = await exportToGoogleWorkspace(o);
  assert.equal(resumed.status, "verified");
  assert.equal(resumed.remoteId, first.remoteId);
  assert.equal(fake.creates, 1);
});

test("a token for a different account creates nothing", async () => {
  fake.identity = "someone-else@example.com";
  const result = await exportToGoogleWorkspace(options());
  assert.equal(result.status, "accountMismatch");
  assert.equal(fake.creates, 0);
});

test("a request id cannot be reused for different content", async () => {
  const o = options();
  await exportToGoogleWorkspace(o);
  const other = await exportToGoogleWorkspace({ ...o, content: { ...doc, title: "Other" } });
  assert.equal(other.status, "requestReused");
  assert.equal(fake.creates, 1);
});

test("the transport refuses origins outside Google's API hosts", async () => {
  const transport = createGoogleFetchTransport(async () => "t");
  await assert.rejects(transport({ method: "GET", url: "https://example.com/x" }), /Refused/u);
});

test("invalid or unsupported content is refused, not silently dropped", async () => {
  const result = await exportToGoogleWorkspace(options({ content: { title: "x", blocks: [{ type: "table", rows: [] }] } }));
  assert.equal(result.status, "invalid");
  assert.equal(fake.creates, 0);
  assert.equal(googleDocumentSchema.safeParse({ title: "t", blocks: [{ type: "paragraph", runs: [{ text: "a", link: "javascript:alert(1)" }] }] }).success, false);
});

test("Docs ranges are exact UTF-16 positions after the single insertion", () => {
  const plan = compileDocsRequests(googleDocumentSchema.parse(doc));
  const bold = plan.requests.find((r) => (r as any).updateTextStyle?.textStyle?.bold) as any;
  const slice = plan.text.slice(bold.updateTextStyle.range.startIndex - 1, bold.updateTextStyle.range.endIndex - 1);
  assert.equal(slice, "grew 12%");
});

test("a doc readback that differs (wrong style) is reported, not verified", async () => {
  // Server ignores heading styles: simulate by stripping updateParagraphStyle through a wrapping transport.
  const base = createGoogleFetchTransport(async () => "test-token", [fake.base]);
  const result = await exportToGoogleWorkspace(options({
    transport: async (req) => {
      if (req.method === "POST" && req.url.endsWith(":batchUpdate")) {
        const body = req.body as { requests: Record<string, unknown>[] };
        return base({ ...req, body: { requests: body.requests.filter((r) => !("updateParagraphStyle" in r)) } });
      }
      return base(req);
    },
  }));
  assert.equal(result.status, "incomplete");
  assert.ok(result.mismatches?.some((m) => /style/u.test(m)));
});

test("concurrent exports of the same account and request id create exactly one file (in-flight claim)", async () => {
  const journal = new MemoryExportJournal();
  const o = options({ journal });
  const results = await Promise.all([exportToGoogleWorkspace(o), exportToGoogleWorkspace(o), exportToGoogleWorkspace(o)]);
  assert.equal(fake.creates, 1, JSON.stringify(results));
  assert.equal(results.filter((r) => r.status === "verified").length, 1);
  assert.equal(results.filter((r) => r.status === "inProgress").length, 2);
  // The claim is released: a later repeat reuses the verified file.
  const later = await exportToGoogleWorkspace(o);
  assert.equal(later.status, "verified");
  assert.equal(fake.creates, 1);
});

test("two journals over one file (two Host processes) cannot both begin a create", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orv-gj-"));
  try {
    const file = join(dir, "journal.json");
    const a = options({ journal: new FileExportJournal(file) });
    const b = options({ journal: new FileExportJournal(file) });
    const results = await Promise.all([exportToGoogleWorkspace(a), exportToGoogleWorkspace(b)]);
    assert.equal(fake.creates, 1, JSON.stringify(results));
    assert.equal(results.filter((r) => r.status === "verified").length, 1);
    assert.deepEqual(results.map((r) => r.status).sort(), ["uncertain", "verified"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("the file journal survives a restart: a repeated request reuses the file, a lost answer stays uncertain", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orv-gj-"));
  try {
    const file = join(dir, "google", "journal.json");
    const first = await exportToGoogleWorkspace(options({ journal: new FileExportJournal(file) }));
    assert.equal(first.status, "verified");
    // "Restart": a brand new journal object reads the file.
    const repeat = await exportToGoogleWorkspace(options({ journal: new FileExportJournal(file) }));
    assert.equal(repeat.status, "verified");
    assert.equal(repeat.remoteId, first.remoteId);
    assert.equal(fake.creates, 1);

    fake.failCreateOnce = "drop";
    const lost = await exportToGoogleWorkspace(options({ requestId: "req-0000009", journal: new FileExportJournal(file) }));
    assert.equal(lost.status, "uncertain");
    const afterRestart = await exportToGoogleWorkspace(options({ requestId: "req-0000009", journal: new FileExportJournal(file) }));
    assert.equal(afterRestart.status, "uncertain");
    assert.equal(fake.creates, 2, "no hidden retry after the restart");

    const text = await readFile(file, "utf8");
    assert.equal(JSON.parse(text).version, 1);
    assert.equal(text.includes("test-token"), false, "no token in the journal");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("an unreadable file journal is kept aside and exports are refused instead of guessing", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orv-gj-"));
  try {
    const file = join(dir, "journal.json");
    await writeFile(file, "{not json", "utf8");
    await assert.rejects(exportToGoogleWorkspace(options({ journal: new FileExportJournal(file) })), ExportJournalUnreadableError);
    assert.equal(fake.creates, 0);
    assert.ok((await readdir(dir)).some((name) => name.startsWith("journal.json.unreadable-")));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("tables, images and speaker notes are refused with the construct named, never dropped", async () => {
  const table = googleDocumentSchema.safeParse({ title: "t", blocks: [{ type: "table", rows: [] }] });
  const image = googleDocumentSchema.safeParse({ title: "t", blocks: [{ type: "image", url: "https://example.com/a.png" }] });
  assert.equal(table.success, false);
  assert.equal(image.success, false);
  const notes = await exportToGoogleWorkspace(options({ kind: "deck", content: { title: "d", slides: [{ title: [{ text: "a" }], notes: "say this" }] } }));
  assert.equal(notes.status, "invalid");
  assert.match(notes.message, /notes/u);
  const tableResult = await exportToGoogleWorkspace(options({ content: { title: "t", blocks: [{ type: "table", rows: [] }] } }));
  assert.equal(tableResult.status, "invalid");
  assert.match(tableResult.message, /blocks\.0/u);
  assert.equal(fake.creates, 0);
});
