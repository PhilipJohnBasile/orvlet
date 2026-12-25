// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// The generated level and tilemap editor's loopback server (specs/game-engine-mode.md, row 2877):
// it serves only the project's `editor/` folder, with one random token per session, and reads and
// writes the engine's own `assets/levels/level-1.json` through validated requests.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { randomBytes } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { extname, join, resolve, sep } from "node:path";
import type { AddressInfo } from "node:net";
import { gameLevelSchema, gameAssetManifestSchema, levelDigest, type GameAssetManifest, type GameLevel } from "@orvlet/shared/game-engine-mode";

const MAX_BODY = 1024 * 1024;
const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
};

export interface EditorServer {
  url: string;
  close(): Promise<void>;
}

async function readBody(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > MAX_BODY) throw new Error("The editor request body is too large.");
    chunks.push(buffer);
  }
  if (chunks.length === 0) return null;
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function json(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" });
  response.end(JSON.stringify(body));
}

export async function readProjectLevel(root: string): Promise<{ level: GameLevel; digest: number }> {
  const raw = await readFile(join(root, "assets/levels/level-1.json"), "utf8").catch(() => {
    throw new Error("This project has no assets/levels/level-1.json to edit.");
  });
  const parsed = gameLevelSchema.safeParse(JSON.parse(raw));
  if (!parsed.success) throw new Error(`The level file is not a version-1 level: ${parsed.error.issues[0]?.message ?? "invalid"}`);
  return { level: parsed.data, digest: levelDigest(parsed.data) };
}

export async function writeProjectLevel(root: string, level: GameLevel): Promise<number> {
  const parsed = gameLevelSchema.safeParse(level);
  if (!parsed.success) throw new Error(`The level is not valid: ${parsed.error.issues[0]?.message ?? "invalid"}`);
  await writeFile(join(root, "assets/levels/level-1.json"), `${JSON.stringify(parsed.data, null, 2)}\n`, "utf8");
  return levelDigest(parsed.data);
}

export async function readProjectAssets(root: string): Promise<GameAssetManifest | null> {
  const raw = await readFile(join(root, "assets/assets.json"), "utf8").catch(() => null);
  if (!raw) return null;
  return gameAssetManifestSchema.safeParse(JSON.parse(raw)).data ?? null;
}

export async function startEditorServer(root: string): Promise<EditorServer> {
  const token = randomBytes(16).toString("hex");
  const prefix = `/r/${token}`;
  const editorRoot = resolve(join(root, "editor"));
  const server: Server = createServer((request, response) => {
    void (async () => {
      try {
        const url = new URL(request.url ?? "/", "http://127.0.0.1");
        if (!url.pathname.startsWith(`${prefix}/`)) {
          json(response, 403, { error: "This editor belongs to another game project." });
          return;
        }
        const rest = url.pathname.slice(prefix.length);
        if (rest === "/api/level") {
          if (request.method === "GET") {
            json(response, 200, await readProjectLevel(root));
            return;
          }
          if (request.method === "POST") {
            const body = (await readBody(request)) as { level?: unknown } | null;
            if (!body || typeof body !== "object") throw new Error("A level save needs a level object.");
            const digest = await writeProjectLevel(root, body.level as GameLevel);
            json(response, 200, { ok: true, digest });
            return;
          }
        }
        if (rest === "/api/assets" && request.method === "GET") {
          json(response, 200, { manifest: await readProjectAssets(root) });
          return;
        }
        if (request.method !== "GET" && request.method !== "HEAD") {
          json(response, 405, { error: "Method not allowed." });
          return;
        }
        const relative = decodeURIComponent(rest === "/" ? "/index.html" : rest);
        if (relative.includes("\0") || relative.includes("..")) {
          json(response, 404, { error: "Not found." });
          return;
        }
        const path = resolve(editorRoot, `.${relative}`);
        if (!(path === editorRoot || path.startsWith(editorRoot.endsWith(sep) ? editorRoot : `${editorRoot}${sep}`))) {
          json(response, 404, { error: "Not found." });
          return;
        }
        if (!Object.hasOwn(MIME, extname(path))) {
          json(response, 404, { error: "Not found." });
          return;
        }
        const data = await readFile(path).catch(() => null);
        if (!data) {
          json(response, 404, { error: "Not found." });
          return;
        }
        response.writeHead(200, { "content-type": MIME[extname(path)] ?? "application/octet-stream", "cache-control": "no-store", "x-content-type-options": "nosniff" });
        response.end(request.method === "HEAD" ? undefined : data);
      } catch (error) {
        json(response, 400, { error: error instanceof Error ? error.message : "The editor request failed." });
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
    url: `http://127.0.0.1:${port}/r/${token}/index.html`,
    close: () => new Promise<void>((resolveClose) => server.close(() => resolveClose())),
  };
}
