import type { IncomingMessage, ServerResponse } from "node:http";

export const MAX_FORM_BYTES = 16 * 1024;

export class RouteError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly oauthError?: string,
    readonly headers: Record<string, string> = {},
  ) {
    super(message);
  }
}

export const SECURITY_HEADERS: Record<string, string> = {
  "Cache-Control": "no-store",
  Pragma: "no-cache",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "DENY",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Resource-Policy": "same-origin",
};

/** The approval page runs only its own script; it can talk only to this origin. */
export const APPROVAL_CSP =
  "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

export function send(response: ServerResponse, status: number, body: string, contentType: string, extra: Record<string, string> = {}) {
  if (response.headersSent) return;
  response.writeHead(status, { ...SECURITY_HEADERS, "Content-Type": contentType, ...extra });
  response.end(body);
}

export function sendJson(response: ServerResponse, status: number, value: unknown, extra: Record<string, string> = {}) {
  send(response, status, JSON.stringify(value), "application/json; charset=utf-8", extra);
}

/** HTML text and attribute escaping for untrusted values (client names, URIs). */
export function escapeHtml(value: string): string {
  return value.replace(/[&<>"'`]/gu, (character) => `&#${character.charCodeAt(0)};`);
}

async function readBody(request: IncomingMessage, limit: number, contentType: string): Promise<string> {
  const type = request.headers["content-type"]?.split(";")[0]?.trim().toLowerCase();
  if (type !== contentType) throw new RouteError(415, `Send ${contentType}.`, "invalid_request");
  const declared = Number(request.headers["content-length"] ?? "0");
  if (declared > limit) throw new RouteError(413, "The request is too large.", "invalid_request", { Connection: "close" });
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
    size += buffer.length;
    if (size > limit) throw new RouteError(413, "The request is too large.", "invalid_request", { Connection: "close" });
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export async function readJson(request: IncomingMessage, limit: number): Promise<unknown> {
  const text = await readBody(request, limit, "application/json");
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new RouteError(400, "The request is not valid JSON.", "invalid_request");
  }
}

/** application/x-www-form-urlencoded with each parameter at most once (RFC 6749 §3.2). */
export async function readForm(request: IncomingMessage): Promise<Map<string, string>> {
  const params = new URLSearchParams(await readBody(request, MAX_FORM_BYTES, "application/x-www-form-urlencoded"));
  const form = new Map<string, string>();
  for (const [key, value] of params) {
    if (form.has(key)) throw new RouteError(400, `${key} is repeated.`, "invalid_request");
    form.set(key, value);
  }
  return form;
}

export function single(url: URL, name: string): string | null {
  const values = url.searchParams.getAll(name);
  if (values.length > 1) throw new RouteError(400, `${name} is repeated.`);
  return values[0] ?? null;
}
