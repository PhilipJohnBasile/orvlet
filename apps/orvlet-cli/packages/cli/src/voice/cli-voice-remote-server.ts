// Remote dictation server on this Mac (specs/cli-voice.md, "Remote dictation with this Mac's
// microphone"): loopback only, token protected, one dictation at a time. It runs the existing CLI
// voice module, so recording and transcription stay on this Mac; only text is returned.
import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { CliVoice } from "./cli-voice.js";

export const REMOTE_MIC_DEFAULT_PORT = 47815;
export const REMOTE_MIC_PATH = "/v1/dictation";
const MAX_BODY_BYTES = 1024;

export type RemoteMicLine = { type: "partial"; text: string } | { type: "final"; text: string } | { type: "message"; message: string };

export interface RemoteMicServer {
  port: number;
  token: string;
  /** Closes the listener and cancels a dictation in flight. */
  close(): Promise<void>;
}

function tokenMatches(header: string | undefined, token: string): boolean {
  const presented = /^Bearer ([A-Za-z0-9_-]{16,128})$/u.exec(header ?? "")?.[1];
  if (!presented) return false;
  const left = Buffer.from(presented);
  const right = Buffer.from(token);
  return left.length === right.length && timingSafeEqual(left, right);
}

function readBounded(request: IncomingMessage): Promise<boolean> {
  return new Promise((resolve) => {
    let size = 0;
    request.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        resolve(false);
        request.destroy();
      }
    });
    request.on("end", () => resolve(size <= MAX_BODY_BYTES));
    request.on("error", () => resolve(false));
  });
}

function plain(response: ServerResponse, status: number, text: string): void {
  response.writeHead(status, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
  response.end(`${text}\n`);
}

export async function startRemoteMicServer(input: {
  voice: Pick<CliVoice, "dictate">;
  port?: number;
  token?: string;
  logger?: { info(message: string): void };
}): Promise<RemoteMicServer> {
  const token = input.token ?? randomBytes(32).toString("base64url");
  let active: AbortController | null = null;
  const server: Server = createServer((request, response) => {
    void (async () => {
      if (request.url !== REMOTE_MIC_PATH) return plain(response, 404, "Not found.");
      if (request.method !== "POST") return plain(response, 405, "Use POST.");
      // The token is checked before anything starts (a wrong token never reaches the microphone).
      if (!tokenMatches(request.headers.authorization, token)) return plain(response, 401, "Wrong or missing token.");
      if (!(await readBounded(request))) return plain(response, 413, "The request body is too large.");
      if (active) return plain(response, 409, "Another dictation is running.");
      const controller = new AbortController();
      active = controller;
      // The remote CLI cancelled, exited, or the tunnel closed: cancel at once.
      response.on("close", () => controller.abort());
      response.writeHead(200, { "content-type": "application/x-ndjson", "cache-control": "no-store" });
      const send = (line: RemoteMicLine) => {
        if (!response.writableEnded && !response.destroyed) response.write(`${JSON.stringify(line)}\n`);
      };
      try {
        input.logger?.info("Remote dictation started.");
        const result = await input.voice.dictate({
          signal: controller.signal,
          onPartial: (text) => send({ type: "partial", text }),
        });
        send("text" in result ? { type: "final", text: result.text } : { type: "message", message: result.message });
      } catch (error) {
        send({ type: "message", message: error instanceof Error ? error.message : String(error) });
      } finally {
        if (active === controller) active = null;
        input.logger?.info("Remote dictation ended.");
        response.end();
      }
    })();
  });
  server.on("connection", (socket) => socket.setNoDelay(true));
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(input.port ?? REMOTE_MIC_DEFAULT_PORT, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : (input.port ?? REMOTE_MIC_DEFAULT_PORT);
  return {
    port,
    token,
    close: () =>
      new Promise<void>((resolve) => {
        active?.abort();
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
