// The HTTPS listener of a project share (specs/project-share-members-row1478.md). It reuses the remote
// control transport checks (Host / Origin / Sec-Fetch-Site, per-source rate limits, bearer tokens) and
// serves only the member routes: there is no route to list the project, other tasks or settings. It
// owns no task or file state. Electron-free so it can be tested end to end.
import { createServer, type Server } from "node:https";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Socket } from "node:net";
import {
  collabJoinBodySchema,
  projectShareBranchBodySchema,
  projectShareMessageBodySchema,
  projectSharePolicyDecideBodySchema,
  projectSharePolicyRequestBodySchema,
  projectSharePolicyWithdrawBodySchema,
  projectShareWriteBodySchema,
  PROJECT_SHARE_MAX_WRITE_CHARS,
} from "@orvlet/shared";
import type { RemoteControlRateLimiter } from "../remoteControl/remoteControlAuth.js";
import { checkRemoteControlRequestHeaders, formatRemoteControlHost } from "../remoteControl/remoteControlNetwork.js";
import { PROJECT_SHARE_WEB_ASSETS } from "./projectShareWebAssets.js";

export const PROJECT_SHARE_LONG_POLL_MS = 25_000;
const MAX_BODY_BYTES = 16 * 1024;
const MAX_WRITE_BODY_BYTES = PROJECT_SHARE_MAX_WRITE_CHARS * 3 + 4096;

export interface ProjectShareMemberIdentity {
  id: string;
  name: string;
}

export class ProjectShareHttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export type ProjectShareJoinFailure = "noSession" | "expired" | "wrong" | "locked" | "exhausted" | "full";

/** What the listener asks of the controller; every method checks the member's scope and role. */
export interface ProjectShareHttpBackend {
  now(): number;
  join(input: { code: string; name: string | undefined; userAgent: string | undefined; source: string }): Promise<
    { ok: true; token: string; member: ProjectShareMemberIdentity } | { ok: false; reason: ProjectShareJoinFailure }
  >;
  authenticate(authorization: string | undefined): ProjectShareMemberIdentity | null;
  memberSignal(member: ProjectShareMemberIdentity): AbortSignal;
  /** Long poll on the member's view; resolves with `{ version, ... }`. */
  view(member: ProjectShareMemberIdentity, after: number | null, signal: AbortSignal): Promise<Record<string, unknown>>;
  task(member: ProjectShareMemberIdentity, taskId: string, after: number | null, signal: AbortSignal): Promise<Record<string, unknown>>;
  message(member: ProjectShareMemberIdentity, taskId: string, text: string): Promise<Record<string, unknown>>;
  branch(member: ProjectShareMemberIdentity, taskId: string): Promise<Record<string, unknown>>;
  readFile(member: ProjectShareMemberIdentity, path: string): Promise<Record<string, unknown>>;
  writeFile(member: ProjectShareMemberIdentity, path: string, content: string, expectedSha256: string): Promise<Record<string, unknown>>;
  /** A bound member's policy view, request or decision, answered by the Local Host policy owner. */
  policy(
    member: ProjectShareMemberIdentity,
    action:
      | { kind: "policyView" }
      | { kind: "policyRequest"; scope: { kind: "workspace" } | { kind: "group"; id: string }; role: "viewer" | "member" | "admin" | "owner" }
      | { kind: "policyDecide"; policyRequestId: string; approve: boolean }
      | { kind: "policyWithdraw"; policyRequestId: string },
  ): Promise<Record<string, unknown>>;
  leave(member: ProjectShareMemberIdentity): void;
}

export interface ProjectShareListener {
  readonly port: number;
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
  "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

const JOIN_FAILURES: Record<ProjectShareJoinFailure, [number, string]> = {
  noSession: [410, "There is no invitation right now. Ask the host for a new code."],
  expired: [410, "The code expired. Ask the host for a new code."],
  wrong: [401, "That code is not right. Check the code the host gave you."],
  locked: [429, "Too many wrong codes from this device. Try again in 10 minutes."],
  exhausted: [410, "The invitation ended after too many wrong codes. Ask the host for a new code."],
  full: [409, "This project share is full. Ask the host to remove a member first."],
};

function sendJson(response: ServerResponse, status: number, value: unknown) {
  if (response.headersSent) return;
  response.writeHead(status, { ...SECURITY_HEADERS, "Content-Type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(value));
}

async function readJsonBody(request: IncomingMessage, limit: number): Promise<unknown> {
  const type = request.headers["content-type"]?.split(";")[0]?.trim().toLowerCase();
  if (type !== "application/json") throw new ProjectShareHttpError(415, "Send JSON.");
  if (Number(request.headers["content-length"] ?? "0") > limit) throw new ProjectShareHttpError(413, "The request is too large.");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
    size += buffer.length;
    if (size > limit) throw new ProjectShareHttpError(413, "The request is too large.");
    chunks.push(buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  } catch {
    throw new ProjectShareHttpError(400, "The request is not valid JSON.");
  }
}

function parseAfter(url: URL): number | null {
  const raw = url.searchParams.get("after");
  if (raw === null) return null;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

export function startProjectShareListener(options: {
  address: string;
  port: number;
  certificatePem: string;
  privateKeyPem: string;
  backend: ProjectShareHttpBackend;
  limiter: RemoteControlRateLimiter;
  onError?: (error: unknown) => void;
}): Promise<ProjectShareListener> {
  const { backend, limiter } = options;
  const sockets = new Set<Socket>();
  const shutdown = new AbortController();
  let expectedHost = formatRemoteControlHost(options.address, options.port);

  const authenticate = (request: IncomingMessage, source: string): ProjectShareMemberIdentity => {
    if (limiter.isAuthLocked(source, backend.now())) throw new ProjectShareHttpError(429, "Too many failed attempts. Try again in 10 minutes.");
    const member = backend.authenticate(request.headers.authorization);
    if (!member) {
      limiter.recordAuthFailure(source, backend.now());
      throw new ProjectShareHttpError(401, "You are not a member of this project share. The host may have removed you or stopped sharing.");
    }
    return member;
  };

  const withAbort = async <T>(request: IncomingMessage, member: ProjectShareMemberIdentity, run: (signal: AbortSignal) => Promise<T>) => {
    const abort = new AbortController();
    const onGone = () => abort.abort();
    const gone = backend.memberSignal(member);
    request.on("close", onGone);
    shutdown.signal.addEventListener("abort", onGone, { once: true });
    gone.addEventListener("abort", onGone, { once: true });
    try {
      return await run(abort.signal);
    } finally {
      request.off("close", onGone);
      shutdown.signal.removeEventListener("abort", onGone);
      gone.removeEventListener("abort", onGone);
    }
  };

  const handleApi = async (request: IncomingMessage, response: ServerResponse, url: URL, source: string) => {
    const method = request.method ?? "GET";
    const path = url.pathname.slice("/api/v1/".length);
    if (path === "join" && method === "POST") {
      if (limiter.isAuthLocked(source, backend.now())) throw new ProjectShareHttpError(429, JOIN_FAILURES.locked[1]);
      const parsed = collabJoinBodySchema.safeParse(await readJsonBody(request, MAX_BODY_BYTES));
      if (!parsed.success) throw new ProjectShareHttpError(400, "Enter the code.");
      const result = await backend.join({ code: parsed.data.code, name: parsed.data.name, userAgent: request.headers["user-agent"], source });
      if (!result.ok) {
        const [status, message] = JOIN_FAILURES[result.reason];
        throw new ProjectShareHttpError(status, message);
      }
      sendJson(response, 200, { token: result.token, member: result.member });
      return;
    }
    const routes: Record<string, string> = {
      view: "GET",
      task: "GET",
      file: "GET|POST",
      message: "POST",
      branch: "POST",
      leave: "POST",
      policy: "GET",
      "policy/request": "POST",
      "policy/decide": "POST",
      "policy/withdraw": "POST",
    };
    if (!Object.hasOwn(routes, path)) throw new ProjectShareHttpError(404, "Not found.");
    if (!routes[path]!.split("|").includes(method)) throw new ProjectShareHttpError(405, "Method not allowed.");
    const member = authenticate(request, source);
    if (path === "view") {
      sendJson(response, 200, await withAbort(request, member, (signal) => backend.view(member, parseAfter(url), signal)));
      return;
    }
    if (path === "task") {
      const taskId = url.searchParams.get("id") ?? "";
      sendJson(response, 200, await withAbort(request, member, (signal) => backend.task(member, taskId, parseAfter(url), signal)));
      return;
    }
    if (path === "file" && method === "GET") {
      sendJson(response, 200, await backend.readFile(member, url.searchParams.get("path") ?? ""));
      return;
    }
    if (path === "policy") {
      sendJson(response, 200, await backend.policy(member, { kind: "policyView" }));
      return;
    }
    if (path === "policy/request" || path === "policy/decide" || path === "policy/withdraw") {
      const raw = await readJsonBody(request, MAX_BODY_BYTES);
      if (path === "policy/request") {
        const parsed = projectSharePolicyRequestBodySchema.safeParse(raw);
        if (!parsed.success) throw new ProjectShareHttpError(400, "Name the role and where you need it.");
        sendJson(response, 200, await backend.policy(member, { kind: "policyRequest", scope: parsed.data.scope, role: parsed.data.role }));
        return;
      }
      if (path === "policy/withdraw") {
        const parsed = projectSharePolicyWithdrawBodySchema.safeParse(raw);
        if (!parsed.success) throw new ProjectShareHttpError(400, "Name the request to withdraw.");
        sendJson(response, 200, await backend.policy(member, { kind: "policyWithdraw", policyRequestId: parsed.data.requestId }));
        return;
      }
      const parsed = projectSharePolicyDecideBodySchema.safeParse(raw);
      if (!parsed.success) throw new ProjectShareHttpError(400, "Name the request and the decision.");
      sendJson(response, 200, await backend.policy(member, { kind: "policyDecide", policyRequestId: parsed.data.requestId, approve: parsed.data.approve }));
      return;
    }
    if (path === "leave") {
      backend.leave(member);
      sendJson(response, 200, { ok: true });
      return;
    }
    const body = await readJsonBody(request, path === "file" ? MAX_WRITE_BODY_BYTES : MAX_BODY_BYTES);
    if (path === "file") {
      const parsed = projectShareWriteBodySchema.safeParse(body);
      if (!parsed.success) throw new ProjectShareHttpError(400, "That change is not valid.");
      sendJson(response, 200, await backend.writeFile(member, parsed.data.path, parsed.data.content, parsed.data.expectedSha256));
      return;
    }
    if (path === "message") {
      const parsed = projectShareMessageBodySchema.safeParse(body);
      if (!parsed.success) throw new ProjectShareHttpError(400, "That message is not valid.");
      sendJson(response, 200, await backend.message(member, parsed.data.taskId, parsed.data.text));
      return;
    }
    const parsed = projectShareBranchBodySchema.safeParse(body);
    if (!parsed.success) throw new ProjectShareHttpError(400, "Name the conversation to branch.");
    sendJson(response, 200, await backend.branch(member, parsed.data.taskId));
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
      const asset = request.method === "GET" && Object.hasOwn(PROJECT_SHARE_WEB_ASSETS, url.pathname) ? PROJECT_SHARE_WEB_ASSETS[url.pathname] : undefined;
      if (!asset) {
        sendJson(response, request.method === "GET" ? 404 : 405, { error: "Not found." });
        return;
      }
      response.writeHead(200, {
        ...SECURITY_HEADERS,
        "Content-Type": asset.contentType,
        ...(url.pathname === "/" ? { "Content-Security-Policy": PAGE_CSP } : {}),
      });
      response.end(asset.body);
    } catch (error) {
      if (error instanceof ProjectShareHttpError) {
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
  server.on("tlsClientError", () => {});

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
            server.close(() => done());
            for (const socket of sockets) socket.destroy();
            sockets.clear();
          }),
      });
    });
  });
}
