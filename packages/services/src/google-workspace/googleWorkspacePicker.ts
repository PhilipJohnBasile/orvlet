// Google Picker step for in-place edits (specs/google-workspace-in-place-edit.md, "Google Picker"):
// a one-time page on 127.0.0.1 loads Google's Picker with the saved sign-in's drive.file access token,
// the user's own developer key and project number. Picking a file grants Orvlet drive.file access to
// it; the page posts the picked ids back to the same listener with a one-time state.
import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";

export const GOOGLE_PICKER_SCRIPT_URL = "https://apis.google.com/js/api.js";
export const GOOGLE_PICKER_TIMEOUT_MS = 10 * 60_000;
const MAX_BODY_BYTES = 64 * 1024;
const PICKABLE_MIME_TYPES = [
  "application/vnd.google-apps.document",
  "application/vnd.google-apps.spreadsheet",
  "application/vnd.google-apps.presentation",
] as const;

export interface GooglePickedDocument {
  id: string;
  mimeType: (typeof PICKABLE_MIME_TYPES)[number];
  name: string;
}

export class GooglePickerError extends Error {
  constructor(readonly code: "cancelled" | "timeout" | "rejected", message: string) {
    super(message);
    this.name = "GooglePickerError";
  }
}

export interface GooglePickerPage {
  /** Open this in the system browser. Served once. */
  pageUrl: string;
  picked: Promise<GooglePickedDocument[]>;
  close(): void;
}

export interface GooglePickerPageOptions {
  accessToken: string;
  developerKey: string;
  appId: string;
  /** Google's Picker loader, or the loopback stub's in tests. */
  scriptUrl?: string;
  timeoutMs?: number;
}

const sameText = (left: string, right: string) => {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
};

async function readJson(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) throw new Error("too large");
    chunks.push(chunk as Buffer);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

/** The picked documents in a page's answer, or undefined when it is not a valid answer. */
export function parsePickedDocuments(value: unknown): GooglePickedDocument[] | undefined {
  if (!Array.isArray(value) || value.length === 0 || value.length > 20) return undefined;
  const docs: GooglePickedDocument[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== "object") return undefined;
    const { id, mimeType, name } = entry as Record<string, unknown>;
    if (typeof id !== "string" || !/^[A-Za-z0-9_-]{10,200}$/u.test(id)) return undefined;
    if (typeof mimeType !== "string" || !(PICKABLE_MIME_TYPES as readonly string[]).includes(mimeType)) return undefined;
    docs.push({ id, mimeType: mimeType as GooglePickedDocument["mimeType"], name: typeof name === "string" ? name.slice(0, 500) : "" });
  }
  return docs;
}

const jsonForScript = (value: unknown) => JSON.stringify(value).replace(/</gu, "\\u003c").replace(/>/gu, "\\u003e").replace(/&/gu, "\\u0026");

function pickerHtml(config: Record<string, unknown>, nonce: string): string {
  // The page script only builds the Picker and posts the answer back; it never sends the token anywhere else.
  const script = `
const config = JSON.parse(document.getElementById("picker-config").textContent);
const status = (text) => { document.getElementById("status").textContent = text; };
const post = (path, body) => fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
function onPicked(data) {
  const picker = google.picker;
  const action = data[picker.Response.ACTION];
  if (action === picker.Action.PICKED) {
    const docs = data[picker.Response.DOCUMENTS].map((doc) => ({ id: doc[picker.Document.ID], mimeType: doc[picker.Document.MIME_TYPE], name: doc[picker.Document.NAME] }));
    post("/picked", { state: config.state, docs }).then(() => status("Orvlet can now use the picked file. You can close this page and return to Orvlet."), () => status("Orvlet did not receive the pick. Return to Orvlet and try again."));
  } else if (action === picker.Action.CANCEL) {
    post("/cancelled", { state: config.state }).finally(() => status("Nothing was picked. You can close this page."));
  }
}
function build() {
  const picker = google.picker;
  const view = new picker.DocsView(picker.ViewId.DOCS).setMimeTypes(config.mimeTypes.join(",")).setIncludeFolders(false).setSelectFolderEnabled(false);
  new picker.PickerBuilder().addView(view).setOAuthToken(config.accessToken).setDeveloperKey(config.developerKey).setAppId(config.appId).setCallback(onPicked).build().setVisible(true);
}
const loader = document.createElement("script");
loader.src = config.scriptUrl;
loader.onload = () => gapi.load("picker", { callback: build });
loader.onerror = () => status("Google's file picker could not be loaded.");
document.head.appendChild(loader);`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Pick a file for Orvlet</title></head><body><h1>Pick a Google Docs, Sheets or Slides file for Orvlet</h1><p id="status">Loading Google's file picker…</p><script type="application/json" id="picker-config">${jsonForScript(config)}</script><script nonce="${nonce}">${script}</script></body></html>`;
}

/** Starts the one-time Picker page; the promise settles with the picked files, a cancel or a timeout. */
export async function startGooglePickerPage(options: GooglePickerPageOptions): Promise<GooglePickerPage> {
  const state = randomBytes(24).toString("base64url");
  const pagePath = `/pick/${randomBytes(32).toString("base64url")}`;
  const scriptUrl = options.scriptUrl ?? GOOGLE_PICKER_SCRIPT_URL;
  const scriptOrigin = new URL(scriptUrl).origin;
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const port = (server.address() as { port: number }).port;
  const host = `127.0.0.1:${port}`;
  const pageUrl = `http://${host}${pagePath}`;
  let served = false;
  let settled = false;
  let resolvePicked!: (docs: GooglePickedDocument[]) => void;
  let rejectPicked!: (error: GooglePickerError) => void;
  const picked = new Promise<GooglePickedDocument[]>((resolve, reject) => {
    resolvePicked = resolve;
    rejectPicked = reject;
  });
  picked.catch(() => undefined);
  const timer = setTimeout(() => finish(undefined, new GooglePickerError("timeout", "The file picker timed out. Nothing was picked.")), options.timeoutMs ?? GOOGLE_PICKER_TIMEOUT_MS);
  timer.unref?.();
  function finish(docs?: GooglePickedDocument[], error?: GooglePickerError) {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    // Let the answer to the page's last request go out before the listener closes.
    setTimeout(() => {
      server.close();
      server.closeAllConnections?.();
    }, 50).unref?.();
    if (error) rejectPicked(error);
    else resolvePicked(docs!);
  }
  server.on("request", (request, response) => {
    const answer = (status: number, body: string, type = "application/json") => {
      response.writeHead(status, { "cache-control": "no-store", "content-type": type, "x-content-type-options": "nosniff" });
      response.end(body);
    };
    void (async () => {
      if (request.headers.host !== host) return answer(404, "{}");
      const path = new URL(request.url ?? "/", `http://${host}`).pathname;
      if (request.method === "GET" && path === pagePath) {
        if (served || settled) return answer(410, "<!doctype html><p>This page was already used. Start the file picker again in Orvlet.</p>", "text/html; charset=utf-8");
        served = true;
        const nonce = randomBytes(16).toString("base64");
        const config = {
          accessToken: options.accessToken,
          developerKey: options.developerKey,
          appId: options.appId,
          scriptUrl,
          state,
          mimeTypes: PICKABLE_MIME_TYPES,
        };
        response.writeHead(200, {
          "cache-control": "no-store",
          "content-type": "text/html; charset=utf-8",
          "referrer-policy": "no-referrer",
          "x-content-type-options": "nosniff",
          "content-security-policy": [
            "default-src 'none'",
            `script-src 'nonce-${nonce}' ${scriptOrigin} https://apis.google.com https://*.gstatic.com`,
            "frame-src https://docs.google.com https://drive.google.com https://*.google.com",
            "connect-src 'self' https://*.google.com https://*.googleapis.com",
            "img-src https: data:",
            "style-src 'unsafe-inline' https://*.gstatic.com https://fonts.googleapis.com",
            "font-src https://fonts.gstatic.com",
          ].join("; "),
        });
        return void response.end(pickerHtml(config, nonce));
      }
      if (request.method === "POST" && (path === "/picked" || path === "/cancelled")) {
        let body: Record<string, unknown>;
        try {
          body = (await readJson(request)) as Record<string, unknown>;
        } catch {
          return answer(400, "{}");
        }
        if (!body || typeof body.state !== "string" || !sameText(body.state, state) || settled) return answer(400, "{}");
        if (path === "/cancelled") {
          answer(200, "{}");
          return finish(undefined, new GooglePickerError("cancelled", "The file picker was closed. Nothing was picked."));
        }
        const docs = parsePickedDocuments(body.docs);
        if (!docs) return answer(400, "{}");
        answer(200, JSON.stringify({ ok: true }));
        return finish(docs);
      }
      return answer(404, "{}");
    })().catch(() => answer(500, "{}"));
  });
  return { pageUrl, picked, close: () => finish(undefined, new GooglePickerError("cancelled", "The file picker was cancelled.")) };
}
