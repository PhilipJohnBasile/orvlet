// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Per-run loopback preview server (specs/game-engine-mode.md, rows 2845, 2848): bound to 127.0.0.1,
// one random token per run, serving only the project's dist folder, with the save, log, state and
// replay endpoints the generated runtime posts to. Closed with the run.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { extname, resolve, sep } from "node:path";
import type { AddressInfo } from "node:net";

const MAX_BODY_BYTES = 2 * 1024 * 1024;
const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".wasm": "application/wasm",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
};

export interface PreviewCallbacks {
  log(payload: { level: string; message: string; frame?: number; crash?: boolean; stack?: string }): Promise<void>;
  state(payload: { frames?: number; fps?: number; score?: number; digest?: number; renderer?: string | null; mods?: string[]; over?: boolean; message?: string }): Promise<void>;
  save(body: { slot: string; backend: string; bytesBase64: string; stateDigest: number }): Promise<unknown>;
  load(slot: string): Promise<unknown>;
  replay(body: { name: string; seed: number; frames: number; inputs: unknown[]; digests: number[]; mods: string[]; startBytes?: string; renderer?: string | null }): Promise<unknown>;
  playtest(body: { report: unknown; videoBase64: string }): Promise<unknown>;
  version(): { generation: number; buildId: string | null };
}

export interface PreviewServer {
  server: Server;
  token: string;
  port: number;
  baseUrl: string;
  close(): Promise<void>;
}

async function readJson(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > MAX_BODY_BYTES) throw new Error("The preview request body is too large.");
    chunks.push(buffer);
  }
  if (chunks.length === 0) return null;
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "cross-origin-resource-policy": "same-origin",
  });
  response.end(text);
}

export async function startPreview(distDir: string, callbacks: PreviewCallbacks): Promise<PreviewServer> {
  const token = randomBytes(16).toString("hex");
  const prefix = `/r/${token}`;
  const root = resolve(distDir);
  const server = createServer((request, response) => {
    void (async () => {
      try {
        const url = new URL(request.url ?? "/", "http://127.0.0.1");
        if (!url.pathname.startsWith(`${prefix}/`)) {
          sendJson(response, 403, { error: "This preview belongs to another run." });
          return;
        }
        const rest = url.pathname.slice(prefix.length);
        if (rest.startsWith("/api/")) {
          if (request.method === "GET" && rest === "/api/version") {
            sendJson(response, 200, callbacks.version());
            return;
          }
          if (request.method === "GET" && rest === "/api/save") {
            const slot = (url.searchParams.get("slot") ?? "auto").slice(0, 80);
            sendJson(response, 200, await callbacks.load(slot));
            return;
          }
          if (request.method !== "POST") {
            sendJson(response, 405, { error: "Method not allowed." });
            return;
          }
          const body = (await readJson(request)) ?? {};
          if (rest === "/api/log") {
            const shaped = body as { level?: unknown; message?: unknown; frame?: unknown; crash?: unknown; stack?: unknown };
            if (typeof shaped.message !== "string") throw new Error("A log line needs a message.");
            await callbacks.log({
              level: typeof shaped.level === "string" ? shaped.level.slice(0, 20) : "info",
              message: shaped.message.slice(0, 8000),
              ...(typeof shaped.frame === "number" ? { frame: shaped.frame } : {}),
              ...(shaped.crash === true ? { crash: true } : {}),
              ...(typeof shaped.stack === "string" ? { stack: shaped.stack.slice(0, 8000) } : {}),
            });
            sendJson(response, 200, { ok: true });
            return;
          }
          if (rest === "/api/state") {
            const state = body as Record<string, unknown>;
            await callbacks.state({
              ...(typeof state.frames === "number" ? { frames: state.frames } : {}),
              ...(typeof state.fps === "number" ? { fps: state.fps } : {}),
              ...(typeof state.score === "number" ? { score: state.score } : {}),
              ...(typeof state.digest === "number" ? { digest: state.digest } : {}),
              ...(typeof state.renderer === "string" || state.renderer === null ? { renderer: state.renderer as string | null } : {}),
              ...(Array.isArray(state.mods) ? { mods: state.mods.filter((value): value is string => typeof value === "string").slice(0, 32) } : {}),
              ...(typeof state.over === "boolean" ? { over: state.over } : {}),
              ...(typeof state.message === "string" ? { message: state.message.slice(0, 1000) } : {}),
            });
            sendJson(response, 200, { ok: true });
            return;
          }
          if (rest === "/api/save") {
            const save = body as { slot?: unknown; backend?: unknown; bytesBase64?: unknown; stateDigest?: unknown };
            if (typeof save.slot !== "string" || typeof save.backend !== "string" || typeof save.bytesBase64 !== "string" || typeof save.stateDigest !== "number") {
              throw new Error("A save needs slot, backend, bytesBase64 and stateDigest.");
            }
            sendJson(response, 200, await callbacks.save({ slot: save.slot.slice(0, 80), backend: save.backend, bytesBase64: save.bytesBase64, stateDigest: save.stateDigest >>> 0 }));
            return;
          }
          if (rest === "/api/playtest") {
            const playtest = body as { report?: unknown; videoBase64?: unknown };
            if (!playtest.report || typeof playtest.videoBase64 !== "string" || playtest.videoBase64.length === 0) {
              throw new Error("A playtest needs a report and its recorded video.");
            }
            sendJson(response, 200, await callbacks.playtest({ report: playtest.report, videoBase64: playtest.videoBase64 }));
            return;
          }
          if (rest === "/api/replay") {
            const replay = body as { name?: unknown; seed?: unknown; frames?: unknown; inputs?: unknown; digests?: unknown; mods?: unknown; startBytes?: unknown; renderer?: unknown };
            if (typeof replay.name !== "string" || typeof replay.seed !== "number" || typeof replay.frames !== "number" || !Array.isArray(replay.inputs) || !Array.isArray(replay.digests)) {
              throw new Error("A replay needs name, seed, frames, inputs and digests.");
            }
            sendJson(response, 200, await callbacks.replay({
              name: replay.name.slice(0, 60),
              seed: replay.seed >>> 0,
              frames: replay.frames,
              inputs: replay.inputs.slice(0, 200_000),
              digests: replay.digests.slice(0, 100_000),
              mods: Array.isArray(replay.mods) ? replay.mods.filter((value): value is string => typeof value === "string").slice(0, 32) : [],
              ...(typeof replay.startBytes === "string" ? { startBytes: replay.startBytes.slice(0, 2 * 1024 * 1024) } : {}),
              ...(typeof replay.renderer === "string" || replay.renderer === null ? { renderer: replay.renderer as string | null } : {}),
            }));
            return;
          }
          sendJson(response, 404, { error: "Unknown preview endpoint." });
          return;
        }
        if (request.method !== "GET" && request.method !== "HEAD") {
          sendJson(response, 405, { error: "Method not allowed." });
          return;
        }
        const relative = decodeURIComponent(rest === "/" ? "/index.html" : rest);
        if (relative.includes("\0") || relative.includes("..")) {
          sendJson(response, 404, { error: "Not found." });
          return;
        }
        const path = resolve(root, `.${relative}`);
        if (!(path === root || path.startsWith(root.endsWith(sep) ? root : `${root}${sep}`))) {
          sendJson(response, 404, { error: "Not found." });
          return;
        }
        if (!Object.hasOwn(MIME, extname(path))) {
          sendJson(response, 404, { error: "Not found." });
          return;
        }
        const data = await readFile(path).catch(() => null);
        if (!data) {
          sendJson(response, 404, { error: "Not found." });
          return;
        }
        response.writeHead(200, {
          "content-type": MIME[extname(path)] ?? "application/octet-stream",
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
          "cross-origin-resource-policy": "same-origin",
        });
        response.end(request.method === "HEAD" ? undefined : data);
      } catch (error) {
        sendJson(response, 400, { error: error instanceof Error ? error.message : "The preview request failed." });
      }
    })();
  });
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", rejectListen);
      resolveListen();
    });
  });
  const port = (server.address() as AddressInfo).port;
  return {
    server,
    token,
    port,
    baseUrl: `http://127.0.0.1:${port}/r/${token}`,
    close: () => new Promise<void>((resolveClose) => server.close(() => resolveClose())),
  };
}

export function previewUrl(preview: PreviewServer, params: { seed: number; backend: string; capacity: number; mods: boolean; crt: boolean; renderer: "auto" | "webgpu" | "webgl2"; accessibility?: { palette: string; speed: number; captions: boolean; remap: Record<string, string> }; coop?: boolean }): string {
  const query = new URLSearchParams({
    seed: String(params.seed),
    backend: params.backend,
    capacity: String(params.capacity),
    mods: params.mods ? "1" : "0",
    crt: params.crt ? "1" : "0",
    renderer: params.renderer,
  });
  if (params.accessibility) {
    query.set("palette", params.accessibility.palette);
    query.set("speed", String(params.accessibility.speed));
    query.set("captions", params.accessibility.captions ? "1" : "0");
    for (const [action, key] of Object.entries(params.accessibility.remap)) query.set(`${action}Key`, key);
  }
  if (params.coop) query.set("coop", "1");
  return `${preview.baseUrl}/index.html?${query.toString()}`;
}

export { MAX_BODY_BYTES };
