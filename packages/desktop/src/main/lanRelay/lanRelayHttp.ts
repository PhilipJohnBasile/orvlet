// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// The HTTPS listener of the LAN member relay (specs/lan-member-relay.md). It reuses the remote control
// transport checks (Host / Origin / Sec-Fetch-Site, per-source rate limits, bearer tokens). Routes:
// `join` (single-use code), `events` (long poll on the member's version), and every other route is
// relayed to the owning window, which answers through its Local Host. It owns no feature state.
// Electron-free so it can be tested end to end.
import { createServer, type Server } from "node:https";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Socket } from "node:net";
import { z } from "zod";
import { LAN_RELAY_MAX_BODY_BYTES, type LanRelayFeature } from "@orvlet/shared";
import type { RemoteControlRateLimiter } from "../remoteControl/remoteControlAuth.js";
import { checkRemoteControlRequestHeaders, formatRemoteControlHost } from "../remoteControl/remoteControlNetwork.js";

export const LAN_RELAY_LONG_POLL_MS = 25_000;

export interface LanRelayMemberIdentity {
  ref: string;
  name: string;
  tokenId: string;
}

export class LanRelayHttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export type LanRelayJoinFailure = "wrong" | "expired" | "locked" | "full";

export interface LanRelayHttpBackend {
  now(): number;
  join(input: { code: string; source: string }): { ok: true; token: string; member: LanRelayMemberIdentity } | { ok: false; reason: LanRelayJoinFailure };
  authenticate(authorization: string | undefined): LanRelayMemberIdentity | null;
  memberSignal(member: LanRelayMemberIdentity): AbortSignal;
  events(member: LanRelayMemberIdentity, after: number | null, signal: AbortSignal): Promise<{ version: number }>;
  relay(
    member: LanRelayMemberIdentity,
    request: { route: string; method: "GET" | "POST"; query: Record<string, string>; body?: unknown },
  ): Promise<{ status: number; body: unknown }>;
  leave(member: LanRelayMemberIdentity): void;
}

export interface LanRelayListener {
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

const JOIN_FAILURES: Record<LanRelayJoinFailure, [number, string]> = {
  wrong: [401, "That code is not right or was already used. Ask for a new code."],
  expired: [410, "The code expired. Ask for a new code."],
  locked: [429, "Too many wrong codes from this device. Try again in 10 minutes."],
  full: [409, "No more people can join right now."],
};

const joinBodySchema = z.object({ code: z.string().trim().min(4).max(32) }).passthrough();
const ROUTE = /^[a-z][a-z0-9/-]{0,63}$/u;

function sendJson(response: ServerResponse, status: number, value: unknown) {
  if (response.headersSent) return;
  response.writeHead(status, { ...SECURITY_HEADERS, "Content-Type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(value));
}

async function readJsonBody(request: IncomingMessage): Promise<unknown> {
  const type = request.headers["content-type"]?.split(";")[0]?.trim().toLowerCase();
  if (type !== "application/json") throw new LanRelayHttpError(415, "Send JSON.");
  if (Number(request.headers["content-length"] ?? "0") > LAN_RELAY_MAX_BODY_BYTES) throw new LanRelayHttpError(413, "The request is too large.");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
    size += buffer.length;
    if (size > LAN_RELAY_MAX_BODY_BYTES) throw new LanRelayHttpError(413, "The request is too large.");
    chunks.push(buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  } catch {
    throw new LanRelayHttpError(400, "The request is not valid JSON.");
  }
}

export function startLanRelayListener(options: {
  feature: LanRelayFeature;
  address: string;
  port: number;
  certificatePem: string;
  privateKeyPem: string;
  backend: LanRelayHttpBackend;
  limiter: RemoteControlRateLimiter;
  assets: Record<string, { contentType: string; body: string }>;
  onError?: (error: unknown) => void;
}): Promise<LanRelayListener> {
  const { backend, limiter } = options;
  const sockets = new Set<Socket>();
  const shutdown = new AbortController();
  let expectedHost = formatRemoteControlHost(options.address, options.port);

  const authenticate = (request: IncomingMessage, source: string): LanRelayMemberIdentity => {
    if (limiter.isAuthLocked(source, backend.now())) throw new LanRelayHttpError(429, "Too many failed attempts. Try again in 10 minutes.");
    const member = backend.authenticate(request.headers.authorization);
    if (!member) {
      limiter.recordAuthFailure(source, backend.now());
      throw new LanRelayHttpError(401, "Your access ended or this code was never accepted. Ask for a new code.");
    }
    return member;
  };

  const handleApi = async (request: IncomingMessage, response: ServerResponse, url: URL, source: string) => {
    const method = request.method === "POST" ? "POST" : request.method === "GET" ? "GET" : null;
    if (!method) throw new LanRelayHttpError(405, "Method not allowed.");
    const route = url.pathname.slice("/api/v1/".length);
    if (route === "join") {
      if (method !== "POST") throw new LanRelayHttpError(405, "Method not allowed.");
      if (limiter.isAuthLocked(source, backend.now())) throw new LanRelayHttpError(429, JOIN_FAILURES.locked[1]);
      const parsed = joinBodySchema.safeParse(await readJsonBody(request));
      if (!parsed.success) throw new LanRelayHttpError(400, "Enter the code.");
      const result = backend.join({ code: parsed.data.code, source });
      if (!result.ok) {
        if (result.reason === "wrong") limiter.recordAuthFailure(source, backend.now());
        const [status, message] = JOIN_FAILURES[result.reason];
        throw new LanRelayHttpError(status, message);
      }
      sendJson(response, 200, { token: result.token, member: { ref: result.member.ref, name: result.member.name } });
      return;
    }
    if (!ROUTE.test(route)) throw new LanRelayHttpError(404, "Not found.");
    const member = authenticate(request, source);
    if (route === "events") {
      const raw = url.searchParams.get("after");
      const after = raw !== null && Number.isSafeInteger(Number(raw)) ? Number(raw) : null;
      const abort = new AbortController();
      const onGone = () => abort.abort();
      const gone = backend.memberSignal(member);
      request.on("close", onGone);
      shutdown.signal.addEventListener("abort", onGone, { once: true });
      gone.addEventListener("abort", onGone, { once: true });
      try {
        sendJson(response, 200, await backend.events(member, after, abort.signal));
      } finally {
        request.off("close", onGone);
        shutdown.signal.removeEventListener("abort", onGone);
        gone.removeEventListener("abort", onGone);
      }
      return;
    }
    const query: Record<string, string> = {};
    for (const [key, value] of url.searchParams) {
      if (key.length <= 64 && value.length <= 512 && Object.keys(query).length < 16) query[key] = value;
    }
    const body = method === "POST" ? await readJsonBody(request) : undefined;
    const answer = await backend.relay(member, { route, method, query, ...(body !== undefined ? { body } : {}) });
    if (route === "leave" && answer.status < 300) backend.leave(member);
    sendJson(response, answer.status, answer.body);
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
      const asset = request.method === "GET" && Object.hasOwn(options.assets, url.pathname) ? options.assets[url.pathname] : undefined;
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
      if (error instanceof LanRelayHttpError) {
        sendJson(response, error.status, { error: error.message });
        return;
      }
      options.onError?.(error);
      sendJson(response, 500, { error: "Something went wrong on the other Mac." });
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
