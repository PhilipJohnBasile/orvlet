// First-launch measurement of an agent's startup prompt (row 3081, specs/agent-prompt-fit-preflight-row3081.md).
// A transparent loopback forwarder for ONE interactive launch: every request goes unchanged (headers, body, streaming) to
// the endpoint the launch would have used, so the agent behaves exactly as without it. The only thing it reads is the
// size of the first inference requests (the agent's instructions plus tool definitions) and the prompt-token count the
// model server reports for them. It closes when the launch ends; nothing leaves this Mac and nothing is stored but numbers.
import { once } from "node:events";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { NormalizedAgentLauncherEndpoint } from "@orvlet/shared/agent-launchers";
import { promptTokensFromResponseText } from "@orvlet/shared/agent-prompt-fit";
import { expectedInferencePath } from "./agentLauncherCheckProxy.js";

const SCAN_CHARS = 128 * 1024;
const MAX_INFERENCE_REQUESTS = 4;
const HOP_BY_HOP = new Set(["connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade", "content-length", "host"]);

export interface AgentLauncherMeasureProxy {
  /** The endpoint the launched agent uses instead of the real one: same protocol and path, loopback origin. */
  endpoint: NormalizedAgentLauncherEndpoint;
  close(): Promise<void>;
}

export interface MeasuredStartup {
  /** Characters of the request body that was the largest of the first inference requests. */
  characters: number;
  /** The model server's own prompt-token count for that request, when its response carried one. */
  promptTokens: number | null;
}

function readBody(request: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.once("end", () => resolve(Buffer.concat(chunks)));
    request.once("error", reject);
  });
}

export async function createAgentLauncherMeasureProxy(input: {
  endpoint: NormalizedAgentLauncherEndpoint;
  /** Called each time a larger startup request is seen (the first requests include small ones such as titles). */
  onMeasured: (measured: MeasuredStartup) => void;
  onClosed?: () => void;
}): Promise<AgentLauncherMeasureProxy> {
  const inferencePath = expectedInferencePath(input.endpoint.path, input.endpoint.protocol);
  let seen = 0;
  let best: MeasuredStartup = { characters: 0, promptTokens: null };
  const server: Server = createServer((request, response) => {
    void (async () => {
      const method = request.method?.toUpperCase() ?? "GET";
      const body = method === "GET" || method === "HEAD" ? undefined : await readBody(request);
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      const isInference = method === "POST" && url.pathname.replace(/\/+$/u, "") === inferencePath;
      const slot = isInference && seen < MAX_INFERENCE_REQUESTS ? (seen += 1, body!.length) : null;
      const headers = new Headers();
      for (const [name, value] of Object.entries(request.headers)) {
        if (value !== undefined && !HOP_BY_HOP.has(name)) headers.set(name, Array.isArray(value) ? value.join(", ") : value);
      }
      const controller = new AbortController();
      response.once("close", () => { if (!response.writableEnded) controller.abort(); });
      let upstream: Response;
      try {
        upstream = await fetch(new URL(`${url.pathname}${url.search}`, input.endpoint.origin), {
          method,
          headers,
          ...(body ? { body } : {}),
          redirect: "manual",
          signal: controller.signal,
        });
      } catch {
        if (!response.headersSent) response.writeHead(502, { "content-type": "text/plain; charset=utf-8" });
        response.end("The model endpoint could not be reached.");
        return;
      }
      response.statusCode = upstream.status;
      upstream.headers.forEach((value, name) => { if (!HOP_BY_HOP.has(name.toLowerCase()) && name.toLowerCase() !== "content-encoding") response.setHeader(name, value); });
      let head = "";
      let tail = "";
      try {
        if (upstream.body) {
          for await (const value of upstream.body) {
            const chunk = Buffer.from(value);
            if (slot !== null) {
              const text = chunk.toString("utf8");
              if (head.length < SCAN_CHARS) head += text;
              tail = (tail + text).slice(-SCAN_CHARS);
            }
            if (!response.write(chunk)) await once(response, "drain", { signal: controller.signal });
          }
        }
        response.end();
      } catch {
        if (!response.writableEnded) response.destroy();
      }
      if (slot !== null && slot > best.characters && upstream.status >= 200 && upstream.status < 300) {
        best = { characters: slot, promptTokens: promptTokensFromResponseText(`${head}\n${tail}`) };
        input.onMeasured(best);
      }
    })().catch(() => {
      if (!response.destroyed) response.destroy();
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    server.close();
    throw new Error("The launch measurement proxy did not receive a loopback port.");
  }
  const origin = `http://127.0.0.1:${address.port}`;
  // A launch whose exit was never reported cannot keep the forwarder open forever.
  const expiry = setTimeout(() => { void close(); }, 12 * 60 * 60_000).unref();
  server.once("close", () => {
    clearTimeout(expiry);
    input.onClosed?.();
  });
  function close() {
    return new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  }
  return {
    endpoint: { base: `${origin}${input.endpoint.path}`, origin, path: input.endpoint.path, protocol: input.endpoint.protocol },
    close,
  };
}
