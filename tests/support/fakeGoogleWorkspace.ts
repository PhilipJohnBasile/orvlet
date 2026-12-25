// Loopback stand-in for Google's OAuth, Drive, Docs and Slides REST surfaces (specs/google-docs-slides-export.md),
// plus existing editable files (Docs with revisions, Sheets values, Slides text boxes) and a Google Picker
// stub for in-place edits (specs/google-workspace-in-place-edit.md). Written by Orvlet's tests: it proves
// Orvlet's side of the protocol only, never real Google behaviour.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export interface FakeDoc { kind: "document"; name: string; parents: string[]; text: string; paras: { start: number; named: string; bullet: boolean }[]; styles: Map<number, Record<string, unknown>> }
export interface FakeDeck { kind: "deck"; name: string; parents: string[]; slides: { id: string; title: string; body: string; bullets: boolean }[] }
export type FakeFile = FakeDoc | FakeDeck;

export interface FakeRequestLog { method: string; path: string; authorized: boolean }

/** An existing Google Doc the user owns (in-place edits): plain paragraphs with a revision. */
export interface FakeEditDoc { title: string; revision: number; text: string }
export interface FakeEditSheet { name: string; version: number; range: string; cells: string[][] }
export interface FakeEditDeck { title: string; revision: number; shapes: { slide: string; objectId: string; text: string }[] }

const MIME = {
  document: "application/vnd.google-apps.document",
  spreadsheet: "application/vnd.google-apps.spreadsheet",
  presentation: "application/vnd.google-apps.presentation",
} as const;

export class FakeGoogleWorkspace {
  files = new Map<string, FakeFile>();
  creates = 0;
  identity = "owner@example.com";
  clientId = "1234567890-abcdef.apps.googleusercontent.com";
  clientSecret = "fake-client-secret-1";
  accessTokenCounter = 0;
  refreshToken = "fake-refresh-token-1";
  /** Scope granted by the token endpoint. */
  grantedScope = "https://www.googleapis.com/auth/drive.file";
  /** When set, the token endpoint answers refresh with this OAuth error (e.g. invalid_grant). */
  refreshError: string | undefined;
  omitRefreshToken = false;
  failCreateOnce: "drop" | "500" | "403" | undefined;
  failBatchOnce = false;
  /** Every request, in order, so tests can show that nothing was contacted. */
  log: FakeRequestLog[] = [];
  authRequests: URLSearchParams[] = [];
  tokenRequests: URLSearchParams[] = [];
  /** Delay (ms) added to Drive file creation, to make races observable. */
  createDelayMs = 0;
  /** Existing files for in-place edits; usable only once granted (drive.file: created by or picked with the app). */
  editDocs = new Map<string, FakeEditDoc>();
  editSheets = new Map<string, FakeEditSheet>();
  editDecks = new Map<string, FakeEditDeck>();
  granted = new Set<string>();
  /** Picker stub: the expected developer key and project number, and the file the "user" picks. */
  pickerDeveloperKey = "AIzaFakeBrowserKey0123456789abcdef";
  pickerAppId = "123456789012";
  pickerChoice: string | undefined;
  /** Every Picker page the stub loaded: what the page carried (token presence, key, appId), never the token. */
  pickerLoads: { tokenMatches: boolean; developerKey: string; appId: string; mimeTypes: string[]; secondLoadStatus?: number }[] = [];
  private codes = new Map<string, { challenge: string; redirectUri: string }>();
  server!: Server;
  base = "";

  async start() {
    this.server = createServer((req, res) => void this.handle(req, res));
    await new Promise<void>((resolve) => this.server.listen(0, "127.0.0.1", resolve));
    this.base = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    return this.base;
  }
  stop() {
    this.server.closeAllConnections();
    this.server.close();
  }
  get currentAccessToken() { return `fake-access-token-${this.accessTokenCounter}`; }

  private async handle(req: IncomingMessage, res: ServerResponse) {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const raw = Buffer.concat(chunks).toString("utf8");
    const url = new URL(req.url ?? "/", this.base);
    const p = url.pathname;
    const send = (status: number, value: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(value)); };
    const authorized = req.headers.authorization === `Bearer ${this.currentAccessToken}` && this.accessTokenCounter > 0;
    this.log.push({ method: req.method ?? "GET", path: p, authorized });

    if (p === "/auth") {
      this.authRequests.push(url.searchParams);
      const redirectUri = url.searchParams.get("redirect_uri") ?? "";
      const code = `fake-code-${this.codes.size + 1}`;
      this.codes.set(code, { challenge: url.searchParams.get("code_challenge") ?? "", redirectUri });
      if (url.searchParams.get("client_id") !== this.clientId) { res.writeHead(400); return void res.end("bad client"); }
      const back = new URL(redirectUri);
      back.searchParams.set("code", code);
      back.searchParams.set("state", url.searchParams.get("state") ?? "");
      res.writeHead(302, { location: back.toString() });
      return void res.end();
    }
    if (p === "/token") {
      const form = new URLSearchParams(raw);
      this.tokenRequests.push(form);
      if (form.get("client_id") !== this.clientId || form.get("client_secret") !== this.clientSecret) return send(401, { error: "invalid_client" });
      if (form.get("grant_type") === "authorization_code") {
        const entry = this.codes.get(form.get("code") ?? "");
        if (!entry || entry.redirectUri !== form.get("redirect_uri")) return send(400, { error: "invalid_grant" });
        const { createHash } = await import("node:crypto");
        const challenge = createHash("sha256").update(form.get("code_verifier") ?? "").digest("base64url");
        if (challenge !== entry.challenge) return send(400, { error: "invalid_grant" });
        this.codes.delete(form.get("code")!);
        this.accessTokenCounter += 1;
        return send(200, { access_token: this.currentAccessToken, expires_in: 3600, scope: this.grantedScope, token_type: "Bearer", ...(this.omitRefreshToken ? {} : { refresh_token: this.refreshToken }) });
      }
      if (form.get("grant_type") === "refresh_token") {
        if (this.refreshError) return send(400, { error: this.refreshError });
        if (form.get("refresh_token") !== this.refreshToken) return send(400, { error: "invalid_grant" });
        this.accessTokenCounter += 1;
        return send(200, { access_token: this.currentAccessToken, expires_in: 3600, scope: this.grantedScope, token_type: "Bearer" });
      }
      return send(400, { error: "unsupported_grant_type" });
    }

    if (p === "/picker/api.js") {
      res.writeHead(200, { "content-type": "text/javascript" });
      return void res.end("/* loopback Picker stub: the test drives the page through /picker/open */");
    }
    if (p === "/picker/open") return void (await this.pickerOpen(url, send));

    if (!authorized) return send(401, {});
    const body = raw ? JSON.parse(raw) : undefined;
    const edited = this.handleEdit(req.method ?? "GET", url, body, send);
    if (edited) return;
    if (p === "/drive/v3/about") return send(200, { user: { emailAddress: this.identity } });
    if (p === "/drive/v3/files" && req.method === "POST") {
      if (this.createDelayMs) await new Promise((r) => setTimeout(r, this.createDelayMs));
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

  /** Picker stub: loads the one-time page like a browser, checks what it carries and answers like the Picker. */
  private async pickerOpen(url: URL, send: (status: number, value: unknown) => void) {
    const page = url.searchParams.get("page") ?? "";
    let html: string;
    try {
      const pageUrl = new URL(page);
      if (pageUrl.hostname !== "127.0.0.1") return send(400, { error: "page must be loopback" });
      const response = await fetch(pageUrl);
      if (!response.ok) return send(502, { error: `page answered ${response.status}` });
      html = await response.text();
      const again = await fetch(pageUrl);
      const match = /<script type="application\/json" id="picker-config">([\s\S]*?)<\/script>/u.exec(html);
      if (!match) return send(502, { error: "no picker config" });
      const config = JSON.parse(match[1]!);
      this.pickerLoads.push({ tokenMatches: config.accessToken === this.currentAccessToken, developerKey: config.developerKey, appId: config.appId, mimeTypes: config.mimeTypes, secondLoadStatus: again.status });
      if (config.accessToken !== this.currentAccessToken || config.developerKey !== this.pickerDeveloperKey || config.appId !== this.pickerAppId) {
        return send(403, { error: "The Picker refused the token, key or project." });
      }
      const choice = this.pickerChoice;
      if (!choice) {
        await fetch(new URL("/cancelled", pageUrl), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ state: config.state }) });
        return send(200, { cancelled: true });
      }
      const mimeType = this.editDocs.has(choice) ? MIME.document : this.editSheets.has(choice) ? MIME.spreadsheet : MIME.presentation;
      const name = this.editDocs.get(choice)?.title ?? this.editSheets.get(choice)?.name ?? this.editDecks.get(choice)?.title ?? "";
      // Picking grants drive.file access to the file, as Google does.
      this.granted.add(choice);
      const answer = await fetch(new URL("/picked", pageUrl), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ state: config.state, docs: [{ id: choice, mimeType, name }] }) });
      return send(answer.ok ? 200 : 502, { picked: choice });
    } catch (error) {
      return send(502, { error: String(error) });
    }
  }

  /** Drive, Docs, Sheets and Slides for the existing editable files; false when the path is not one of them. */
  private handleEdit(method: string, url: URL, body: any, send: (status: number, value: unknown) => void): boolean {
    const p = url.pathname;
    const id = (prefix: string) => (p.startsWith(prefix) ? decodeURIComponent(p.slice(prefix.length).split(/[:/]/u)[0]!) : undefined);
    const known = (fileId: string | undefined) => fileId !== undefined && (this.editDocs.has(fileId) || this.editSheets.has(fileId) || this.editDecks.has(fileId));
    const driveId = id("/drive/v3/files/");
    if (method === "GET" && known(driveId)) {
      // drive.file: a file the app neither created nor was given is hidden.
      if (!this.granted.has(driveId!)) return send(404, { error: { code: 404, message: `File not found: ${driveId}.` } }), true;
      const doc = this.editDocs.get(driveId!);
      const sheet = this.editSheets.get(driveId!);
      const deck = this.editDecks.get(driveId!);
      const fields = url.searchParams.get("fields") ?? "";
      if (fields === "version") return send(200, { version: String(sheet?.version ?? doc?.revision ?? deck?.revision) }), true;
      return send(200, { id: driveId, name: doc?.title ?? sheet?.name ?? deck?.title, mimeType: doc ? MIME.document : sheet ? MIME.spreadsheet : MIME.presentation }), true;
    }
    const docId = id("/docs/v1/documents/");
    if (docId && this.editDocs.has(docId)) {
      if (!this.granted.has(docId)) return send(403, { error: { code: 403, message: "The caller does not have permission", status: "PERMISSION_DENIED" } }), true;
      const doc = this.editDocs.get(docId)!;
      if (method === "GET") {
        let index = 1;
        const content = doc.text.split(/(?<=\n)/u).filter(Boolean).map((line) => {
          const element = { startIndex: index, endIndex: index + line.length, paragraph: { elements: [{ textRun: { content: line } }] } };
          index += line.length;
          return element;
        });
        return send(200, { documentId: docId, title: doc.title, revisionId: `rev-${doc.revision}`, body: { content: [{ endIndex: 1, sectionBreak: {} }, ...content] } }), true;
      }
      if (body.writeControl?.requiredRevisionId !== `rev-${doc.revision}`) {
        return send(400, { error: { code: 400, status: "INVALID_ARGUMENT", message: `The required revision ID ${body.writeControl?.requiredRevisionId} does not match the latest revision.` } }), true;
      }
      for (const item of body.requests) {
        if (item.deleteContentRange) {
          const { startIndex, endIndex } = item.deleteContentRange.range;
          doc.text = doc.text.slice(0, startIndex - 1) + doc.text.slice(endIndex - 1);
        } else if (item.insertText) {
          const at = item.insertText.location.index - 1;
          doc.text = doc.text.slice(0, at) + item.insertText.text + doc.text.slice(at);
        }
      }
      doc.revision += 1;
      return send(200, { documentId: docId, replies: body.requests.map(() => ({})), writeControl: { requiredRevisionId: `rev-${doc.revision}` } }), true;
    }
    const sheetId = id("/sheets/v4/spreadsheets/");
    if (sheetId && this.editSheets.has(sheetId)) {
      if (!this.granted.has(sheetId)) return send(403, { error: { code: 403, message: "The caller does not have permission", status: "PERMISSION_DENIED" } }), true;
      const sheet = this.editSheets.get(sheetId)!;
      if (method === "GET") return send(200, { range: sheet.range, majorDimension: "ROWS", values: sheet.cells }), true;
      if (body.valueInputOption !== "USER_ENTERED") return send(400, { error: { code: 400, message: "valueInputOption" } }), true;
      sheet.cells = body.data[0].values;
      sheet.version += 1;
      return send(200, { spreadsheetId: sheetId, totalUpdatedCells: sheet.cells.flat().length }), true;
    }
    const deckId = id("/slides/v1/presentations/");
    if (deckId && this.editDecks.has(deckId)) {
      if (!this.granted.has(deckId)) return send(403, { error: { code: 403, message: "The caller does not have permission", status: "PERMISSION_DENIED" } }), true;
      const deck = this.editDecks.get(deckId)!;
      if (method === "GET") {
        const slides = [...new Set(deck.shapes.map((shape) => shape.slide))].map((slide) => ({
          objectId: slide,
          pageElements: deck.shapes.filter((shape) => shape.slide === slide).map((shape) => ({ objectId: shape.objectId, shape: { text: { textElements: [{ paragraphMarker: {} }, { textRun: { content: `${shape.text}\n` } }] } } })),
        }));
        return send(200, { presentationId: deckId, title: deck.title, revisionId: `srev-${deck.revision}`, slides }), true;
      }
      if (body.writeControl?.requiredRevisionId !== `srev-${deck.revision}`) return send(400, { error: { code: 400, message: "The required revision ID does not match." } }), true;
      for (const item of body.requests) {
        const shape = deck.shapes.find((candidate) => candidate.objectId === (item.deleteText ?? item.insertText).objectId)!;
        if (item.deleteText) shape.text = "";
        if (item.insertText) shape.text = item.insertText.text + shape.text;
      }
      deck.revision += 1;
      return send(200, { presentationId: deckId, writeControl: { requiredRevisionId: `srev-${deck.revision}` } }), true;
    }
    return false;
  }
}

export function applyDocs(file: FakeDoc, requests: any[]) {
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

