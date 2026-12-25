// The HTTPS listener of a sharing session (specs/collab.md, "Transport and security" and "HTTP API").
// It reuses the remote control transport checks (Host / Origin / Sec-Fetch-Site, per-source rate
// limits, bearer tokens) and serves only the guest routes: there is no route for approvals, stop,
// modes, models or settings. It owns no task state. Electron-free so it can be tested end to end.
import { createServer, type Server } from "node:https";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Socket } from "node:net";
import {
  collabCommentBodySchema,
  collabJoinBodySchema,
  collabPromptBodySchema,
  COLLAB_COEDIT_MAX_BODY_BYTES,
  COLLAB_INBOX_MAX_BODY_BYTES,
  COLLAB_MAX_COMMENT_BODY_BYTES,
  type CollabAttachment,
  type CollabFeedEntry,
  type CollabGuestRole,
  type CollabPromptOutcome,
  type CollabTaskView,
} from "@orvlet/shared";
import type { RemoteControlRateLimiter } from "../remoteControl/remoteControlAuth.js";
import { checkRemoteControlRequestHeaders, formatRemoteControlHost } from "../remoteControl/remoteControlNetwork.js";
import type { VersionedValue } from "../remoteControl/remoteControlVersioned.js";
import { COLLAB_WEB_ASSETS, COLLAB_COEDIT_PAGE } from "./collabWebAssets.js";
import type { CollabDocRelay } from "./collabDocRelay.js";

export const COLLAB_MAX_BODY_BYTES = 16 * 1024;
export const COLLAB_LONG_POLL_MS = 25_000;

/** What one guest page reads (`GET view`): the shared view plus that guest's own grant. */
export interface CollabGuestView {
  task: CollabTaskView | null;
  feed: CollabFeedEntry[];
  canPrompt: boolean;
  ended: string | null;
  /** The file open for co-editing (its base name), or null (specs/collab-coediting.md). */
  doc: { docId: string; name: string } | null;
  /** Who is in the conversation and in which role, so pages can offer @mentions (row 1477). */
  participants: Array<{ id: string; name: string; role: CollabGuestRole }>;
  /** This guest's role and id (specs/collab-group-conversation-row1477.md). */
  role: CollabGuestRole;
  you: string;
}

/** The part of the view every guest shares; the grant, role and id are added per guest. */
export type CollabSharedView = Omit<CollabGuestView, "canPrompt" | "role" | "you">;

export type CollabPromptAnswer = { outcome: CollabPromptOutcome; message?: string };

/** A listener start error in words for the host (like remote control's). */
export function collabListenError(error: unknown, port: number): string {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (code === "EADDRINUSE") return `Port ${port} is already in use. Choose another port.`;
  if (code === "EADDRNOTAVAIL") return "The selected address is no longer available on this Mac.";
  if (code === "EACCES") return `Orvlet is not allowed to listen on port ${port}.`;
  return "Sharing could not start.";
}

export type CollabJoinFailure = "noSession" | "expired" | "wrong" | "locked" | "exhausted" | "full";

export interface CollabGuestIdentity {
  id: string;
  name: string;
}

export interface CollabHttpBackend {
  now(): number;
  join(input: {
    code: string;
    name: string | undefined;
    userAgent: string | undefined;
    source: string;
  }): Promise<{ ok: true; token: string; guest: CollabGuestIdentity } | { ok: false; reason: CollabJoinFailure }>;
  /** The connected guest this bearer token belongs to, or null. */
  authenticate(authorization: string | undefined): CollabGuestIdentity | null;
  /** Aborts when this guest is removed or leaves, so only its open requests end. */
  guestSignal(guest: CollabGuestIdentity): AbortSignal;
  view: VersionedValue<CollabSharedView>;
  /** The shared view as this guest may see it (its own prompt grant). */
  viewFor(guest: CollabGuestIdentity, shared: CollabSharedView): CollabGuestView;
  post(
    guest: CollabGuestIdentity,
    kind: "comment" | "suggestion",
    text: string,
    attachment?: CollabAttachment,
  ):
    | { ok: true; ai?: Promise<CollabPromptAnswer> }
    | { ok: false; status: 403 | 429 | 410; message: string };
  /** The connected guest's role, or null when it is gone. */
  roleOf(guest: CollabGuestIdentity): CollabGuestRole | null;
  /** An attachment's content by id for a connected guest, or null. */
  attachment(guest: CollabGuestIdentity, id: string): CollabAttachment | null;
  prompt(guest: CollabGuestIdentity, text: string): Promise<{ outcome: CollabPromptOutcome; message?: string }>;
  /** The guest question inbox (row 3155); every connected role, including a viewer, may use it. */
  inbox(
    guest: CollabGuestIdentity,
    body: unknown,
    signal?: AbortSignal,
  ): Promise<{ ok: true } | { ok: false; status: 400 | 410 | 413 | 429 | 503; message: string }>;
  leave(guest: CollabGuestIdentity): void;
  /** Co-editing relay of this session (specs/collab-coediting.md). */
  doc: CollabDocRelay;
  postDoc(
    guest: CollabGuestIdentity,
    body: unknown,
  ): { ok: true } | { ok: false; status: 400 | 403 | 409 | 410 | 429 | 503; message: string };
}

export interface CollabListener {
  readonly port: number;
  close(): Promise<void>;
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

const SECURITY_HEADERS: Record<string, string> = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "DENY",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Resource-Policy": "same-origin",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
};

const PAGE_CSP =
  "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

const JOIN_FAILURES: Record<CollabJoinFailure, [number, string]> = {
  noSession: [410, "There is no invitation right now. Ask the host for a new code."],
  expired: [410, "The code expired. Ask the host for a new code."],
  wrong: [401, "That code is not right. Check the code the host gave you."],
  locked: [429, "Too many wrong codes from this device. Try again in 10 minutes."],
  exhausted: [410, "The invitation ended after too many wrong codes. Ask the host for a new code."],
  full: [409, "This session is full. Ask the host to remove a guest first."],
};

function send(response: ServerResponse, status: number, body: string, contentType: string, extra: Record<string, string> = {}) {
  if (response.headersSent || response.writableEnded || response.destroyed) return;
  response.writeHead(status, { ...SECURITY_HEADERS, "Content-Type": contentType, ...extra });
  response.end(body);
}

function sendJson(response: ServerResponse, status: number, value: unknown) {
  send(response, status, JSON.stringify(value), "application/json; charset=utf-8");
}

async function readJsonBody(request: IncomingMessage, limit = COLLAB_MAX_BODY_BYTES): Promise<unknown> {
  const type = request.headers["content-type"]?.split(";")[0]?.trim().toLowerCase();
  if (type !== "application/json") throw new HttpError(415, "Send JSON.");
  if (Number(request.headers["content-length"] ?? "0") > limit) {
    throw new HttpError(413, "The request is too large.");
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
    size += buffer.length;
    if (size > limit) throw new HttpError(413, "The request is too large.");
    chunks.push(buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  } catch {
    throw new HttpError(400, "The request is not valid JSON.");
  }
}

function parseAfter(url: URL): number | null {
  const raw = url.searchParams.get("after");
  if (raw === null) return null;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/** The license texts at the start of the bundled guest script (its leading comment). */
export function coeditLicenses(script: string): string {
  if (!script.startsWith("/*!")) return "The license texts are in /coedit.js.";
  const end = script.indexOf("*/");
  return end > 0 ? `${script.slice(3, end).trim()}\n` : "The license texts are in /coedit.js.";
}

export function startCollabListener(options: {
  address: string;
  port: number;
  certificatePem: string;
  privateKeyPem: string;
  backend: CollabHttpBackend;
  limiter: RemoteControlRateLimiter;
  /** The bundled guest co-editing script; /coedit.js is 404 without it. */
  coeditScript?: string | null;
  onError?: (error: unknown) => void;
}): Promise<CollabListener> {
  const { backend, limiter } = options;
  const sockets = new Set<Socket>();
  const shutdown = new AbortController();
  let expectedHost = formatRemoteControlHost(options.address, options.port);

  const authenticate = (request: IncomingMessage, source: string): CollabGuestIdentity => {
    if (limiter.isAuthLocked(source, backend.now())) {
      throw new HttpError(429, "Too many failed attempts. Try again in 10 minutes.");
    }
    const guest = backend.authenticate(request.headers.authorization);
    if (!guest) {
      limiter.recordAuthFailure(source, backend.now());
      throw new HttpError(401, "You are not in this session. The host may have removed you or stopped sharing.");
    }
    return guest;
  };

  const handleApi = async (request: IncomingMessage, response: ServerResponse, url: URL, source: string) => {
    const method = request.method ?? "GET";
    const path = url.pathname.slice("/api/v1/".length);
    if (path === "join" && method === "POST") {
      if (limiter.isAuthLocked(source, backend.now())) throw new HttpError(429, JOIN_FAILURES.locked[1]);
      const parsed = collabJoinBodySchema.safeParse(await readJsonBody(request));
      if (!parsed.success) throw new HttpError(400, "Enter the code.");
      const result = await backend.join({
        code: parsed.data.code,
        name: parsed.data.name,
        userAgent: request.headers["user-agent"],
        source,
      });
      if (!result.ok) {
        const [status, message] = JOIN_FAILURES[result.reason];
        throw new HttpError(status, message);
      }
      sendJson(response, 200, { token: result.token, guest: result.guest });
      return;
    }
    const known = new Set(["view", "comment", "suggest", "prompt", "inbox", "leave", "doc", "attachment"]);
    if (!known.has(path)) throw new HttpError(404, "Not found.");
    const guest = authenticate(request, source);
    const gone = backend.guestSignal(guest);
    const stillJoined = () => {
      if (gone.aborted) throw new HttpError(401, "The host removed you from this session.");
    };
    if (path === "view") {
      if (method !== "GET") throw new HttpError(405, "Method not allowed.");
      const abort = new AbortController();
      const onGone = () => abort.abort();
      request.on("close", onGone);
      shutdown.signal.addEventListener("abort", onGone, { once: true });
      gone.addEventListener("abort", onGone, { once: true });
      try {
        await backend.view.wait(parseAfter(url), COLLAB_LONG_POLL_MS, abort.signal);
        const { version, value } = backend.view.get();
        // An ended session answers with its reason; a removed guest gets 401.
        if (!value.ended) stillJoined();
        sendJson(response, 200, { version, ...backend.viewFor(guest, value) });
      } finally {
        request.off("close", onGone);
        shutdown.signal.removeEventListener("abort", onGone);
        gone.removeEventListener("abort", onGone);
      }
      return;
    }
    if (path === "doc" && method === "GET") {
      const abort = new AbortController();
      const onGone = () => abort.abort();
      request.on("close", onGone);
      shutdown.signal.addEventListener("abort", onGone, { once: true });
      gone.addEventListener("abort", onGone, { once: true });
      try {
        const after = parseAfter(url);
        if (!backend.doc.hasNews(after, guest.id)) {
          await backend.doc.signal.wait(backend.doc.signal.get().version, COLLAB_LONG_POLL_MS, abort.signal);
        }
        stillJoined();
        sendJson(response, 200, backend.doc.poll(after, guest.id));
      } finally {
        request.off("close", onGone);
        shutdown.signal.removeEventListener("abort", onGone);
        gone.removeEventListener("abort", onGone);
      }
      return;
    }
    if (path === "attachment" && method === "GET") {
      const id = url.searchParams.get("id") ?? "";
      const attachment = id.length > 0 && id.length <= 64 ? backend.attachment(guest, id) : null;
      stillJoined();
      if (!attachment) throw new HttpError(404, "That attachment is not available.");
      sendJson(response, 200, attachment);
      return;
    }
    if (method !== "POST") throw new HttpError(405, "Method not allowed.");
    if (path === "inbox") {
      // A client that disconnects while the sharing window answers is a cancellation, not a hold.
      const abort = new AbortController();
      const onClose = () => {
        if (!response.writableEnded) abort.abort();
      };
      response.on("close", onClose);
      try {
        const body = await readJsonBody(request, COLLAB_INBOX_MAX_BODY_BYTES);
        stillJoined();
        const result = await backend.inbox(guest, body, abort.signal);
        if (!result.ok) throw new HttpError(result.status, result.message);
        sendJson(response, 200, { ok: true, held: true });
      } finally {
        response.off("close", onClose);
      }
      return;
    }
    if (path === "doc") {
      const body = await readJsonBody(request, COLLAB_COEDIT_MAX_BODY_BYTES);
      stillJoined();
      const result = backend.postDoc(guest, body);
      if (!result.ok) throw new HttpError(result.status, result.message);
      sendJson(response, 200, { ok: true });
      return;
    }
    if (path === "leave") {
      backend.leave(guest);
      sendJson(response, 200, { ok: true });
      return;
    }
    const body = await readJsonBody(request, path === "comment" ? COLLAB_MAX_COMMENT_BODY_BYTES : COLLAB_MAX_BODY_BYTES);
    stillJoined();
    if (path === "comment") {
      const parsed = collabCommentBodySchema.safeParse(body);
      if (!parsed.success) throw new HttpError(400, "That message is not valid.");
      const result = backend.post(guest, "comment", parsed.data.text, parsed.data.attachment);
      if (!result.ok) throw new HttpError(result.status, result.message);
      // An `@AI` message from a contributor answers once the sharing window decided.
      sendJson(response, 200, result.ai ? { ok: true, ai: await result.ai } : { ok: true });
      return;
    }
    if (path === "suggest") {
      const parsed = collabPromptBodySchema.safeParse(body);
      if (!parsed.success) throw new HttpError(400, "That message is not valid.");
      const result = backend.post(guest, "suggestion", parsed.data.text);
      if (!result.ok) throw new HttpError(result.status, result.message);
      sendJson(response, 200, { ok: true });
      return;
    }
    if (backend.roleOf(guest) === "viewer") {
      throw new HttpError(403, "The host made you a viewer: you can read this conversation but not post.");
    }
    const parsed = collabPromptBodySchema.safeParse(body);
    if (!parsed.success) throw new HttpError(400, "That prompt is not valid.");
    sendJson(response, 200, await backend.prompt(guest, parsed.data.text));
  };

  const handle = async (request: IncomingMessage, response: ServerResponse) => {
    const source = request.socket.remoteAddress ?? "unknown";
    if (!limiter.allowRequest(source, backend.now())) {
      sendJson(response, 429, { error: "Too many requests. Slow down." });
      return;
    }
    const headers = checkRemoteControlRequestHeaders({
      expectedHost,
      host: request.headers.host,
      origin: request.headers.origin,
      secFetchSite: request.headers["sec-fetch-site"] as string | undefined,
    });
    if (!headers.ok) {
      sendJson(response, headers.status, { error: headers.status === 421 ? "Wrong host." : "Forbidden." });
      return;
    }
    // A request target that is not a valid URL (for example `http://[`) is refused here; parsing
    // it must not reject the handler, which would leave the connection without an answer.
    let url: URL;
    try {
      url = new URL(request.url ?? "/", `https://${expectedHost}`);
    } catch {
      sendJson(response, 400, { error: "Bad request." });
      return;
    }
    try {
      if (url.pathname.startsWith("/api/v1/")) {
        await handleApi(request, response, url, source);
        return;
      }
      const coedit: Record<string, { body: string; contentType: string }> = options.coeditScript
        ? {
            "/coedit": COLLAB_COEDIT_PAGE,
            "/coedit.js": { body: options.coeditScript, contentType: "text/javascript; charset=utf-8" },
            "/coedit-licenses.txt": { body: coeditLicenses(options.coeditScript), contentType: "text/plain; charset=utf-8" },
          }
        : {};
      const assets = { ...COLLAB_WEB_ASSETS, ...coedit };
      const asset = request.method === "GET" && Object.hasOwn(assets, url.pathname) ? assets[url.pathname] : undefined;
      if (!asset) {
        sendJson(response, request.method === "GET" ? 404 : 405, { error: "Not found." });
        return;
      }
      send(response, 200, asset.body, asset.contentType, url.pathname === "/" || url.pathname === "/coedit" ? { "Content-Security-Policy": PAGE_CSP } : {});
    } catch (error) {
      if (error instanceof HttpError) {
        sendJson(response, error.status, { error: error.message });
        return;
      }
      options.onError?.(error);
      sendJson(response, 500, { error: "Something went wrong on the host's Mac." });
    }
  };

  const server: Server = createServer(
    { key: options.privateKeyPem, cert: options.certificatePem, minVersion: "TLSv1.2" },
    (request, response) => void handle(request, response),
  );
  server.headersTimeout = 15_000;
  server.requestTimeout = 60_000;
  server.on("connection", (socket: Socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  server.on("tlsClientError", () => {
    // A browser that has not accepted the certificate yet; nothing to do.
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen({ host: options.address, port: options.port, exclusive: true }, () => {
      server.off("error", reject);
      server.on("error", (error) => options.onError?.(error));
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : options.port;
      expectedHost = formatRemoteControlHost(options.address, port);
      resolve({
        port,
        close: () =>
          new Promise<void>((done) => {
            shutdown.abort();
            backend.view.release();
            server.close(() => done());
            for (const socket of sockets) socket.destroy();
            sockets.clear();
          }),
      });
    });
  });
}
