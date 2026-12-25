// The loopback HTTP listener of one read-only task link
// (specs/task-share-read-only-link-row3152.md, "HTTP"). It checks every request before asking the
// share's backend, serves only the projection's allowed attachments, and owns no task state.
import { createServer, type Server } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Socket } from "node:net";
import {
  TASK_SHARE_MAX_ATTACHMENT_BYTES,
  TASK_SHARE_CHUNK_BYTES, taskShareCursorSchema,
  type TaskShareCursor,
  taskShareAttachmentMime,
  taskShareContentDisposition,
  type TaskShareSnapshot,
} from "@orvlet/shared";
import {
  checkRemoteControlRequestHeaders,
  formatRemoteControlHost,
} from "../remoteControl/remoteControlNetwork.js";
import { taskShareCapabilityMatches } from "./taskShareCapability.js";
import { renderTaskSharePage } from "./taskSharePage.js";

export interface TaskShareAttachmentBytes {
  bytes: Uint8Array;
  mime: string;
  fileName: string;
  totalBytes?: number; binding?: string; nextOffset?: number | null;
}

export interface TaskShareBackend {
  /** The current projection, or null when the task cannot be read in its window now. */
  snapshot(cursor?: TaskShareCursor): Promise<TaskShareSnapshot | null>;
  /** Bytes of one attachment id already checked against the current projection, or null. */
  attachment(attachmentId: string, range?: { cursor?: TaskShareCursor; offset?: number; binding?: string }): Promise<TaskShareAttachmentBytes | null>;
}

export interface TaskShareListener {
  readonly port: number;
  /** Closes the listener and every open connection. */
  close(): Promise<void>;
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
  "sandbox allow-downloads allow-same-origin; default-src 'none'; style-src 'unsafe-inline'; img-src 'none'; script-src 'none'; connect-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const ATTACHMENT_CSP = "sandbox; default-src 'none'; base-uri 'none'; form-action 'none'";
const JSON_CSP = "sandbox; default-src 'none'; base-uri 'none'; form-action 'none'";

const RATE_WINDOW_MS = 60_000;
const RATE_MAX_REQUESTS = 120;

function send(
  response: ServerResponse,
  status: number,
  body: string | Uint8Array,
  contentType: string,
  extra: Record<string, string> = {},
) {
  if (response.headersSent) return;
  response.writeHead(status, { ...SECURITY_HEADERS, "Content-Type": contentType, ...extra });
  response.end(body);
}

function sendJson(response: ServerResponse, status: number, value: unknown) {
  send(response, status, JSON.stringify(value), "application/json; charset=utf-8", {
    "Content-Security-Policy": JSON_CSP,
  });
}

function notFound(response: ServerResponse) {
  sendJson(response, 404, { error: "Not found." });
}

class TaskShareServer {
  constructor(
    private readonly options: {
      capabilityHash: string;
      backend: TaskShareBackend;
      now(): number;
      onError?: (error: unknown) => void;
    },
  ) {}

  private readonly requests = new Map<string, { count: number; resetAt: number }>();
  private revoked = false;
  /** Set after listen; the Host check uses the port the socket actually bound. */
  port = 0;

  /** Revocation closes access at once; the listener itself is closed by the controller. */
  revoke(): void {
    this.revoked = true;
    this.requests.clear();
  }

  private allowRequest(source: string): boolean {
    const now = this.options.now();
    const entry = this.requests.get(source);
    if (!entry || entry.resetAt <= now) {
      this.requests.set(source, { count: 1, resetAt: now + RATE_WINDOW_MS });
      return true;
    }
    entry.count += 1;
    return entry.count <= RATE_MAX_REQUESTS;
  }

  async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const source = request.socket.remoteAddress ?? "unknown";
    if (!this.allowRequest(source)) {
      sendJson(response, 429, { error: "Too many requests. Slow down." });
      return;
    }
    const expectedHost = formatRemoteControlHost("127.0.0.1", this.port);
    const headers = checkRemoteControlRequestHeaders({
      expectedHost,
      host: request.headers.host,
      origin: request.headers.origin,
      secFetchSite: request.headers["sec-fetch-site"] as string | undefined,
      method: request.method,
      path: (request.url ?? "/").split(/[?#]/u, 1)[0],
      secFetchMode: request.headers["sec-fetch-mode"] as string | undefined,
      secFetchDest: request.headers["sec-fetch-dest"] as string | undefined,
      scheme: "http",
    });
    const site = request.headers["sec-fetch-site"];
    if (site && site !== "same-origin" && site !== "none") {
      sendJson(response, 403, { error: "Forbidden." });
      return;
    }
    if (!headers.ok) {
      sendJson(response, headers.status, {
        error: headers.status === 421 ? "Wrong host." : "Forbidden.",
      });
      return;
    }
    let url: URL;
    try {
      url = new URL(request.url ?? "/", `http://${expectedHost}`);
    } catch {
      sendJson(response, 400, { error: "Bad request." });
      return;
    }
    if (this.revoked) {
      notFound(response);
      return;
    }
    const match = /^\/s\/([A-Za-z0-9_-]{43})(\/.*)?$/u.exec(url.pathname);
    if (!match?.[1] || !taskShareCapabilityMatches(match[1], this.options.capabilityHash)) {
      notFound(response);
      return;
    }
    if (request.method !== "GET" && request.method !== "HEAD") {
      sendJson(response, 405, { error: "Method not allowed." });
      return;
    }
    let cursor: TaskShareCursor | undefined;
    const rawCursor = url.searchParams.get("cursor");
    if (rawCursor) {
      try {
        if (rawCursor.length > 2048) throw new Error("Invalid cursor.");
        cursor = taskShareCursorSchema.parse(JSON.parse(Buffer.from(rawCursor, "base64url").toString("utf8")));
      } catch { sendJson(response, 400, { error: "Invalid transcript cursor." }); return; }
    }
    const suffix = match[2] ?? "";
    try {
      if (suffix === "" || suffix === "/") {
        const snapshot = await this.options.backend.snapshot(cursor);
        if (this.revoked) return;
        if (!snapshot) {
          sendJson(response, 404, { error: "This task is not open on this Mac." });
          return;
        }
        send(
          response,
          200,
          request.method === "HEAD" ? "" : renderTaskSharePage(snapshot, `/s/${match[1]}`),
          "text/html; charset=utf-8",
          {
            "Content-Security-Policy": PAGE_CSP,
          },
        );
        return;
      }
      if (suffix === "/transcript.json") {
        const snapshot = await this.options.backend.snapshot(cursor);
        if (this.revoked) return;
        if (!snapshot) {
          sendJson(response, 404, { error: "This task is not open on this Mac." });
          return;
        }
        sendJson(response, 200, snapshot);
        return;
      }
      const attachmentMatch = /^\/attachments\/(r[0-9]{1,12}-[0-9]{1,4})$/u.exec(suffix);
      if (attachmentMatch?.[1]) {
        const snapshot = await this.options.backend.snapshot(cursor);
        if (this.revoked) return;
        const attachment = snapshot?.attachments.find((item) => item.id === attachmentMatch[1]);
        if (!attachment || attachment.available === false || attachment.bytes === undefined) {
          notFound(response);
          return;
        }
        const expectedBytes = attachment.bytes;
        if (snapshot?.cursor) {
          let offset = 0; let binding: string | undefined;
          for (;;) {
            if (this.revoked || response.destroyed) return;
            const chunk = await this.options.backend.attachment(attachment.id, { cursor: snapshot.cursor, offset, ...(binding ? { binding } : {}) });
            if (this.revoked || response.destroyed) return;
            const end = offset + (chunk?.bytes.byteLength ?? 0);
            if (!chunk || !chunk.binding || (binding && binding !== chunk.binding) || chunk.totalBytes !== expectedBytes ||
              chunk.bytes.byteLength > TASK_SHARE_CHUNK_BYTES || end > expectedBytes ||
              chunk.nextOffset !== (end < expectedBytes ? end : null) || (end === offset && end < expectedBytes)) {
              if (response.headersSent) response.destroy(); else notFound(response);
              return;
            }
            binding = chunk.binding;
            if (!response.headersSent) response.writeHead(200, { ...SECURITY_HEADERS,
              "Content-Type": taskShareAttachmentMime(chunk.mime), "Content-Length": String(expectedBytes),
              "Content-Security-Policy": ATTACHMENT_CSP, "Content-Disposition": taskShareContentDisposition(attachment.fileName) });
            if (request.method === "HEAD") { response.end(); return; }
            if (!response.write(chunk.bytes)) await new Promise<void>((resolve) => {
              const done = () => { response.off("drain", done); response.off("close", done); resolve(); };
              response.once("drain", done); response.once("close", done);
            });
            if (chunk.nextOffset === null) { response.end(); return; }
            offset = end;
          }
        }
        const bytes = await this.options.backend.attachment(attachment.id);
        if (this.revoked) return;
        if (!bytes) {
          notFound(response);
          return;
        }
        if (bytes.bytes.byteLength > TASK_SHARE_MAX_ATTACHMENT_BYTES) {
          sendJson(response, 413, { error: "This attachment is too large to share." });
          return;
        }
        send(
          response,
          200,
          request.method === "HEAD" ? "" : bytes.bytes,
          taskShareAttachmentMime(bytes.mime),
          {
            "Content-Security-Policy": ATTACHMENT_CSP,
            "Content-Disposition": taskShareContentDisposition(
              bytes.fileName || attachment.fileName,
            ),
          },
        );
        return;
      }
      notFound(response);
    } catch (error) {
      this.options.onError?.(error);
      if (response.headersSent) response.destroy(); else sendJson(response, 500, { error: "Something went wrong on this Mac." });
    }
  }
}

// The port is assigned after listen; the handler reads it through the instance so the Host check
// always names the bound port.

export function startTaskShareListener(options: {
  capabilityHash: string;
  backend: TaskShareBackend;
  now(): number;
  onError?: (error: unknown) => void;
}): Promise<TaskShareListener> {
  const handler = new TaskShareServer(options);
  const sockets = new Set<Socket>();
  const server: Server = createServer(
    (request, response) => void handler.handle(request, response),
  );
  server.headersTimeout = 15_000;
  server.requestTimeout = 30_000;
  server.on("connection", (socket: Socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen({ host: "127.0.0.1", port: 0, exclusive: true }, () => {
      server.off("error", reject);
      server.on("error", (error) => options.onError?.(error));
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      handler.port = port;
      resolve({
        port,
        close: () =>
          new Promise<void>((done) => {
            handler.revoke();
            server.close(() => done());
            for (const socket of sockets) socket.destroy();
            sockets.clear();
          }),
      });
    });
  });
}
