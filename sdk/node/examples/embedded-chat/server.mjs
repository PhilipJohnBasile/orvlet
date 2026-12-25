// Copyright 2026 The Orvlet contributors
// SPDX-License-Identifier: Apache-2.0
//
// A user-owned host application that embeds the Orvlet agent conversation UI
// (specs/embedded-chat-ui.md, "Sample host application"). It uses only the public @orvlet/sdk
// package: OrvletEmbedHost drives the real `orvlet acp`; the page puts the chat UI in a sandboxed
// frame and shows the host's own approval dialog. Listens on 127.0.0.1 only.
import { randomBytes, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { EMBED_FRAME_CSP, EMBED_FRAME_CSS, EMBED_SCRIPT_HEADERS, OrvletEmbedHost, embedFrameDocument, fileEmbedSessionStore } from "@orvlet/sdk";

const here = dirname(fileURLToPath(import.meta.url));
const cwd = process.env.EMBED_CWD;
const dataDir = process.env.EMBED_DATA_DIR;
if (!cwd || !dataDir) {
  console.error("Set EMBED_CWD (the conversation's folder) and EMBED_DATA_DIR (where this app keeps its data).");
  process.exit(2);
}
const approvals = process.env.EMBED_APPROVALS === "embed" ? "embed" : "host";
// The page token authorizes the page's relay requests. It never enters the frame.
const pageToken = randomBytes(24).toString("base64url");
const hostCookie = randomBytes(24).toString("base64url");
const hostApprovals = new Map();
const rejections = [];
const streams = new Set();

function broadcast(event) {
  const line = `data: ${JSON.stringify(event)}\n\n`;
  for (const response of streams) response.write(line);
}

const host = await OrvletEmbedHost.start({
  policy: {
    cwd,
    approvals,
    attachments: { maxCount: 4, maxBytes: 256 * 1024 },
    sessions: "resume",
    cancel: true,
    showToolInput: true,
    ...(process.env.EMBED_PERMISSION_PROFILE ? { permissionProfile: process.env.EMBED_PERMISSION_PROFILE } : {}),
  },
  store: fileEmbedSessionStore(join(dataDir, "sessions.json")),
  acp: { cwd, ...(process.env.ORVLET_CLI_COMMAND ? { command: JSON.parse(process.env.ORVLET_CLI_COMMAND) } : {}) },
  onRejected: (rejection) => {
    rejections.push({ ...rejection, at: new Date().toISOString() });
    console.log(`embed request refused: ${rejection.method} (${rejection.code})`);
  },
  // Host approvals: the agent's request goes to this page's own dialog, outside the frame.
  hostApproval: (request) =>
    new Promise((resolve) => {
      hostApprovals.set(request.approvalId, resolve);
      request.signal.addEventListener("abort", () => {
        hostApprovals.delete(request.approvalId);
        broadcast({ audience: "host", event: "host_approval_withdrawn", data: { approvalId: request.approvalId } });
      }, { once: true });
      broadcast({
        audience: "host",
        event: "host_approval",
        data: { approvalId: request.approvalId, title: request.title, kind: request.kind ?? null, input: request.rawInput ?? null, options: request.options },
      });
    }),
});
host.subscribe((event) => broadcast({ audience: "embed", ...event }));

const sdkFile = (name) => fileURLToPath(import.meta.resolve(`@orvlet/sdk/${name}`));
const assets = {
  "/": { file: join(here, "public", "index.html"), type: "text/html; charset=utf-8" },
  "/host.js": { file: join(here, "public", "host.js"), type: "text/javascript; charset=utf-8" },
  "/host.css": { file: join(here, "public", "host.css"), type: "text/css; charset=utf-8" },
  "/sdk/chat-frame.js": { file: sdkFile("chat-frame"), type: "text/javascript; charset=utf-8" },
  "/sdk/chat-ui.js": { file: sdkFile("chat-ui"), type: "text/javascript; charset=utf-8" },
};
const HOST_CSP = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

function same(a, b) {
  const left = Buffer.from(String(a ?? ""));
  const right = Buffer.from(String(b ?? ""));
  return left.length === right.length && timingSafeEqual(left, right);
}

function cookie(request, name) {
  for (const part of String(request.headers.cookie ?? "").split(";")) {
    const [key, ...value] = part.trim().split("=");
    if (key === name) return value.join("=");
  }
  return undefined;
}

/** Relay and host routes need this page's token, its cookie and this server's own Origin. */
function authorized(request, origin) {
  const fromOrigin = request.headers.origin === undefined ? request.method === "GET" : request.headers.origin === origin;
  return fromOrigin && same(request.headers["x-page-token"], pageToken) && same(cookie(request, "host_session"), hostCookie);
}

async function body(request) {
  let size = 0;
  const chunks = [];
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 2 * 1024 * 1024) throw new Error("too large");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8") || "null");
}

function json(response, status, value) {
  response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  response.end(JSON.stringify(value));
}

const server = createServer(async (request, response) => {
  const origin = `http://${request.headers.host}`;
  const path = new URL(request.url ?? "/", origin).pathname;
  try {
    if (request.headers.host !== `127.0.0.1:${server.address().port}`) return json(response, 421, { error: "wrong host" });
    if (request.method === "GET" && path === "/frame.html") {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8", "content-security-policy": EMBED_FRAME_CSP, "cache-control": "no-store" });
      return response.end(embedFrameDocument({ scriptUrl: "/sdk/chat-ui.js", styleUrl: "/frame.css" }));
    }
    if (request.method === "GET" && path === "/frame.css") {
      response.writeHead(200, { "content-type": "text/css; charset=utf-8" });
      return response.end(EMBED_FRAME_CSS);
    }
    if (request.method === "GET" && assets[path]) {
      const asset = assets[path];
      let text = await readFile(asset.file, "utf8");
      const headers = { "content-type": asset.type, "cache-control": "no-store", "x-content-type-options": "nosniff" };
      // The frame (opaque origin) loads the chat UI module in CORS mode; it is public and data-free.
      if (path === "/sdk/chat-ui.js") Object.assign(headers, EMBED_SCRIPT_HEADERS);
      if (path === "/") {
        text = text.replace("__PAGE_TOKEN__", pageToken);
        headers["content-security-policy"] = HOST_CSP;
        headers["set-cookie"] = `host_session=${hostCookie}; HttpOnly; SameSite=Strict; Path=/`;
      }
      response.writeHead(200, headers);
      return response.end(text);
    }
    if (!authorized(request, origin)) return json(response, 403, { error: "forbidden" });
    if (request.method === "POST" && path === "/embed/rpc") return json(response, 200, await host.handle(await body(request)));
    if (request.method === "GET" && path === "/embed/events") {
      response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
      response.write(": connected\n\n");
      streams.add(response);
      response.on("close", () => streams.delete(response));
      return;
    }
    const approval = /^\/host\/approvals\/([\w-]+)$/u.exec(path);
    if (request.method === "POST" && approval) {
      const resolve = hostApprovals.get(approval[1]);
      if (!resolve) return json(response, 404, { error: "not pending" });
      const { optionId } = (await body(request)) ?? {};
      hostApprovals.delete(approval[1]);
      resolve(typeof optionId === "string" ? optionId : null);
      return json(response, 200, { answered: true });
    }
    if (request.method === "GET" && path === "/host/audit") return json(response, 200, { rejections, sessionId: host.currentSessionId ?? null });
    return json(response, 404, { error: "not found" });
  } catch {
    if (!response.headersSent) json(response, 400, { error: "bad request" });
    else response.end();
  }
});

server.listen(Number(process.env.PORT ?? 0), "127.0.0.1", () => {
  console.log(`embedded-chat listening on http://127.0.0.1:${server.address().port} (approvals: ${approvals})`);
});

let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  for (const response of streams) response.end();
  server.close();
  server.closeAllConnections();
  await host.close();
  process.exit(0);
}
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
