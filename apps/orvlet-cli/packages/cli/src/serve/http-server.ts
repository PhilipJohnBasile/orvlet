// HTTP listener of `orvlet serve` (specs/headless-server.md, "HTTP API"): loopback only, Host and
// Origin checks before anything else, bearer tokens, no CORS headers, bounded JSON bodies, SSE for
// live events. Every route calls the shared ServeApi.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { ServeApi } from "./api.js";
import type { ServeAuthenticator } from "./auth.js";
import { DASHBOARD_CSP, DASHBOARD_CSS, DASHBOARD_HTML, DASHBOARD_JS } from "./dashboard-assets.js";
import { ServeApiError, toServeApiError } from "./errors.js";
import { OPENAPI_DOCUMENT } from "./openapi.js";
import { handleVideoRoute } from "../video-jobs/videos-http.js";
import type { ServeVideoJobs } from "../video-jobs/video-jobs.js";

const MAX_BODY_BYTES = 1024 * 1024;
const MAX_EVENT_STREAMS = 64;
const MAX_STREAM_BACKLOG_BYTES = 1024 * 1024;

/** A percent-encoded path segment; a malformed escape is a 400, never a raw error. */
function decodePathSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    throw new ServeApiError("invalid_params", "The path is not valid.");
  }
}
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

const BASE_HEADERS = {
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "x-frame-options": "DENY",
};

/** Host must name this loopback listener; an Origin, when sent, must be this server's own origin. */
export function checkRequestOrigin(headers: IncomingMessage["headers"], port: number): string | null {
  const host = String(headers.host ?? "").toLowerCase();
  const match = /^(\[::1\]|[a-z0-9.]+):(\d+)$/u.exec(host);
  if (!match || !LOOPBACK_HOSTS.has(match[1]!) || Number(match[2]) !== port) return "The Host header must name this loopback server.";
  const origin = headers.origin;
  if (origin !== undefined && origin !== `http://${host}`) return "Requests from another origin are refused.";
  return null;
}

function send(response: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  const text = JSON.stringify(body);
  response.writeHead(status, { ...BASE_HEADERS, "content-type": "application/json; charset=utf-8", ...headers });
  response.end(text);
}

function sendAsset(response: ServerResponse, type: string, body: string, csp?: string): void {
  response.writeHead(200, { ...BASE_HEADERS, "content-type": type, ...(csp ? { "content-security-policy": csp } : {}) });
  response.end(body);
}

async function readBody(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) throw new ServeApiError("payload_too_large", "The body is larger than 1 MiB.");
    chunks.push(chunk as Buffer);
  }
  if (size === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new ServeApiError("invalid_params", "The body is not valid JSON.");
  }
}

function bearer(request: IncomingMessage): string | undefined {
  const header = request.headers.authorization;
  return typeof header === "string" && header.startsWith("Bearer ") ? header.slice(7).trim() : undefined;
}

interface Route {
  method: string;
  pattern: RegExp;
  handle(match: RegExpExecArray, body: unknown, url: URL): { method: string; params: Record<string, unknown>; status?: number };
}

const ROUTES: Route[] = [
  { method: "GET", pattern: /^\/v1\/agents$/u, handle: () => ({ method: "agents.list", params: {} }) },
  {
    method: "POST",
    pattern: /^\/v1\/agents\/([^/]+)\/run$/u,
    handle: (m, body) => ({ method: "runs.start", params: { ...(body as object), agentId: decodePathSegment(m[1]!) }, status: 201 }),
  },
  { method: "GET", pattern: /^\/v1\/runs$/u, handle: () => ({ method: "runs.list", params: {} }) },
  { method: "GET", pattern: /^\/v1\/runs\/([^/]+)$/u, handle: (m) => ({ method: "runs.get", params: { runId: m[1] } }) },
  { method: "DELETE", pattern: /^\/v1\/runs\/([^/]+)$/u, handle: (m) => ({ method: "runs.close", params: { runId: m[1] } }) },
  {
    method: "GET",
    pattern: /^\/v1\/runs\/([^/]+)\/events$/u,
    handle: (m, _body, url) => ({
      method: "runs.events",
      params: {
        runId: m[1],
        after: Number(url.searchParams.get("after") ?? 0) || 0,
        reinit: url.searchParams.get("reinit") === "1" || url.searchParams.get("reinit") === "true",
      },
    }),
  },
  {
    method: "POST",
    pattern: /^\/v1\/runs\/([^/]+)\/messages$/u,
    handle: (m, body) => ({ method: "runs.send", params: { ...(body as object), runId: m[1] }, status: 202 }),
  },
  {
    method: "POST",
    pattern: /^\/v1\/runs\/([^/]+)\/approvals\/([^/]+)$/u,
    handle: (m, body) => ({
      method: "runs.approve",
      params: { optionId: (body as { optionId?: unknown }).optionId ?? null, runId: m[1], approvalId: m[2] },
    }),
  },
  {
    method: "DELETE",
    pattern: /^\/v1\/runs\/([^/]+)\/messages\/([^/]+)$/u,
    handle: (m) => ({ method: "runs.cancelMessage", params: { runId: m[1], messageId: decodePathSegment(m[2]!) } }),
  },
  {
    method: "POST",
    pattern: /^\/v1\/runs\/([^/]+)\/cancel$/u,
    handle: (m, body) => ({ method: "runs.cancel", params: { ...(body as object), runId: m[1] } }),
  },
  { method: "POST", pattern: /^\/v1\/runs\/([^/]+)\/grant$/u, handle: (m) => ({ method: "runs.grant", params: { runId: m[1] } }) },
  { method: "GET", pattern: /^\/v1\/dot$/u, handle: () => ({ method: "dot.status", params: {} }) },
  { method: "GET", pattern: /^\/v1\/sidecars$/u, handle: () => ({ method: "sidecars.list", params: {} }) },
  { method: "GET", pattern: /^\/v1\/sidecars\/([^/]+)\/logs$/u, handle: (m) => ({ method: "sidecars.logs", params: { name: m[1] } }) },
  { method: "POST", pattern: /^\/v1\/sidecars\/([^/]+)\/restart$/u, handle: (m) => ({ method: "sidecars.restart", params: { name: m[1] } }) },
  // Durable server workflow control routes (specs/server-workflows.md).
  { method: "GET", pattern: /^\/v1\/workflows\/runs$/u, handle: () => ({ method: "workflows.list", params: {} }) },
  {
    method: "POST",
    pattern: /^\/v1\/workflows\/runs$/u,
    handle: (_m, body) => ({ method: "workflows.start", params: { ...(body as object) }, status: 201 }),
  },
  {
    method: "GET",
    pattern: /^\/v1\/workflows\/runs\/([^/]+)$/u,
    handle: (m) => ({ method: "workflows.show", params: { id: decodePathSegment(m[1]!) } }),
  },
  {
    method: "POST",
    pattern: /^\/v1\/workflows\/runs\/([^/]+)\/resume$/u,
    handle: (m) => ({ method: "workflows.resume", params: { id: decodePathSegment(m[1]!) } }),
  },
  {
    method: "POST",
    pattern: /^\/v1\/workflows\/runs\/([^/]+)\/cancel$/u,
    handle: (m) => ({ method: "workflows.cancel", params: { id: decodePathSegment(m[1]!) } }),
  },
  {
    method: "POST",
    pattern: /^\/v1\/workflows\/signals$/u,
    handle: (_m, body) => ({ method: "workflows.signal", params: { ...(body as object) } }),
  },
  { method: "GET", pattern: /^\/v1\/workflows\/questions$/u, handle: () => ({ method: "workflows.questions", params: {} }) },
  {
    method: "POST",
    pattern: /^\/v1\/workflows\/runs\/([^/]+)\/questions\/([^/]+)\/answer$/u,
    handle: (m, body) => ({
      method: "workflows.questions.answer",
      params: { ...(body as object), id: decodePathSegment(m[1]!), questionId: decodePathSegment(m[2]!) },
    }),
  },
  { method: "GET", pattern: /^\/v1\/workflows\/hooks$/u, handle: () => ({ method: "workflows.hooks", params: {} }) },
  {
    method: "GET",
    pattern: /^\/v1\/workflows\/kv\/([^/]+)$/u,
    handle: (m) => ({ method: "workflows.kv.list", params: { namespace: decodePathSegment(m[1]!) } }),
  },
  {
    method: "GET",
    pattern: /^\/v1\/workflows\/kv\/([^/]+)\/([^/]+)$/u,
    handle: (m) => ({ method: "workflows.kv.get", params: { namespace: decodePathSegment(m[1]!), name: decodePathSegment(m[2]!) } }),
  },
  {
    method: "PUT",
    pattern: /^\/v1\/workflows\/kv\/([^/]+)\/([^/]+)$/u,
    handle: (m, body) => ({
      method: "workflows.kv.set",
      params: { ...(body as object), namespace: decodePathSegment(m[1]!), name: decodePathSegment(m[2]!) },
    }),
  },
  {
    method: "DELETE",
    pattern: /^\/v1\/workflows\/kv\/([^/]+)\/([^/]+)$/u,
    handle: (m) => ({ method: "workflows.kv.delete", params: { namespace: decodePathSegment(m[1]!), name: decodePathSegment(m[2]!) } }),
  },
];

export function createServeHttpServer(input: { api: ServeApi; auth: ServeAuthenticator; port: () => number; videos?: ServeVideoJobs }): Server {
  const { api, auth } = input;
  let openStreams = 0;
  return createServer((request, response) => {
    void (async () => {
      const refusal = checkRequestOrigin(request.headers, input.port());
      if (refusal) return send(response, 403, { error: { code: "forbidden", message: refusal } });
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      if (request.method === "GET" && url.pathname === "/") return sendAsset(response, "text/html; charset=utf-8", DASHBOARD_HTML, DASHBOARD_CSP);
      if (request.method === "GET" && url.pathname === "/dashboard.js") return sendAsset(response, "text/javascript; charset=utf-8", DASHBOARD_JS);
      if (request.method === "GET" && url.pathname === "/dashboard.css") return sendAsset(response, "text/css; charset=utf-8", DASHBOARD_CSS);
      if (request.method === "GET" && url.pathname === "/v1/health") return send(response, 200, api.health());
      if (request.method === "GET" && url.pathname === "/v1/openapi.json") return send(response, 200, OPENAPI_DOCUMENT);
      // OpenAI-shaped local video jobs (specs/local-video-endpoint.md); same bearer tokens and roles.
      if (input.videos) {
        const videos = input.videos;
        const authorizer = {
          authorize: async (incoming: IncomingMessage, need: "view" | "start") => {
            const principal = await auth.authenticate(bearer(incoming), incoming.socket.remoteAddress ?? "unknown");
            await api.authorizeVideos(principal, need);
            return { deviceId: principal.deviceId };
          },
        };
        if (handleVideoRoute(request, response, url, videos, authorizer)) return;
      }
      const route = ROUTES.find((candidate) => candidate.method === request.method && candidate.pattern.test(url.pathname));
      if (!route) return send(response, 404, { error: { code: "not_found", message: "No such route." } });
      const principal = await auth.authenticate(bearer(request), request.socket.remoteAddress ?? "unknown");
      const body = request.method === "POST" || request.method === "PUT" ? await readBody(request) : {};
      if (typeof body !== "object" || body === null || Array.isArray(body))
        throw new ServeApiError("invalid_params", "The body must be a JSON object.");
      const call = route.handle(route.pattern.exec(url.pathname)!, body, url);
      if (call.method === "runs.events" && String(request.headers.accept ?? "").includes("text/event-stream")) {
        // Checks the role and the run before the stream's headers are written.
        await api.call(principal, "runs.get", { runId: call.params.runId });
        if (openStreams >= MAX_EVENT_STREAMS)
          throw new ServeApiError("too_many_runs", `At most ${MAX_EVENT_STREAMS} event streams can be open at once.`);
        openStreams += 1;
        return streamEvents(
          response,
          request,
          (write) =>
            api.subscribe(
              principal,
              String(call.params.runId),
              Number(call.params.after) || 0,
              (event) => write(`id: ${event.seq}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`),
              // Access was revoked while the stream was open (specs/serve-access-control.md).
              (error) => {
                write(`event: error\ndata: ${JSON.stringify({ code: error.code, message: error.message })}\n\n`);
                response.end();
              },
              { reinit: call.params.reinit === true },
            ),
          () => (openStreams -= 1),
        );
      }
      const grant = request.headers["x-orvlet-run-grant"];
      const result = await api.call(principal, call.method, call.params, typeof grant === "string" ? grant : undefined);
      send(response, call.status ?? 200, result);
    })().catch((error: unknown) => {
      const failure = toServeApiError(error);
      if (response.headersSent) return response.end();
      send(response, failure.httpStatus, { error: { code: failure.code, message: failure.message } });
    });
  });
}

/**
 * An SSE stream with backpressure: a client that stops reading and lets more than 1 MiB pile up is
 * disconnected (it reconnects with `after=<last seq>` and loses nothing).
 */
function streamEvents(
  response: ServerResponse,
  request: IncomingMessage,
  subscribe: (write: (text: string) => void) => () => void,
  onClose: () => void,
): void {
  response.writeHead(200, { ...BASE_HEADERS, "content-type": "text/event-stream; charset=utf-8", connection: "keep-alive" });
  let stopped = false;
  const write = (text: string) => {
    if (stopped) return;
    if (response.writableLength > MAX_STREAM_BACKLOG_BYTES) {
      response.destroy();
      return;
    }
    response.write(text);
  };
  write(": connected\n\n");
  const unsubscribe = subscribe(write);
  const keepAlive = setInterval(() => write(": keep-alive\n\n"), 15_000);
  const stop = () => {
    if (stopped) return;
    stopped = true;
    clearInterval(keepAlive);
    unsubscribe();
    onClose();
  };
  request.once("close", stop);
  response.once("close", stop);
}
