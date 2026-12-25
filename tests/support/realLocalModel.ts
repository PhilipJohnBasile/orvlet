// Copyright 2026 The Orvlet contributors
// SPDX-License-Identifier: Apache-2.0
//
// Real local-model acceptance support. A recording proxy on 127.0.0.1 forwards every request
// unchanged to a real OpenAI-compatible local server (for example Ollama at
// http://127.0.0.1:11434/v1) and keeps the request bodies and the streamed answer text, so a test
// can check which model a request went to and what the real model answered. It only observes.
// The upstream must be on loopback: these runs never leave the Mac.
//
// Opt in with ORVLET_REAL_MODEL_ENDPOINT=http://127.0.0.1:11434/v1 (and the model ids the test
// names, for example ORVLET_REAL_MODEL_ID=orvlet-test-qwen30b). Without it the tests skip.
import { once } from "node:events";
import { appendFileSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isolatedEnv, type TestHome } from "./headlessServer.ts";

export const REAL_MODEL_ENDPOINT = process.env.ORVLET_REAL_MODEL_ENDPOINT ?? "";
export const realModelAvailable = REAL_MODEL_ENDPOINT !== "";

export interface RealExchange {
  model: string;
  /** Agent steps offer tools; titles, summaries without tools and other side requests do not. */
  offersTools: boolean;
  body: Record<string, unknown>;
  /** The answer text the real model streamed (or returned), joined. */
  answer: string;
  /** Tool calls the real model made: name and raw arguments. */
  toolCalls: Array<{ name: string; arguments: string }>;
  status: number;
  promptTokens?: number;
  elapsedMs: number;
}

export interface RecordingProxy {
  port: number;
  baseUrl: string;
  exchanges: RealExchange[];
  close(): Promise<void>;
}

function assertLoopback(endpoint: URL): void {
  if (!["127.0.0.1", "localhost", "[::1]"].includes(endpoint.hostname)) {
    throw new Error(`The real local model must run on loopback, not ${endpoint.hostname}.`);
  }
}

/** Parses the answer text, tool calls and usage out of an OpenAI-compatible response body. */
function parseAnswer(raw: string): Pick<RealExchange, "answer" | "toolCalls" | "promptTokens"> {
  let answer = "";
  const calls = new Map<number, { name: string; arguments: string }>();
  let promptTokens: number | undefined;
  const take = (chunk: Record<string, any>) => {
    if (typeof chunk.usage?.prompt_tokens === "number") promptTokens = chunk.usage.prompt_tokens;
    for (const choice of chunk.choices ?? []) {
      const part = choice.delta ?? choice.message ?? {};
      if (typeof part.content === "string") answer += part.content;
      for (const [position, call] of (part.tool_calls ?? []).entries()) {
        const index = typeof call.index === "number" ? call.index : position;
        const entry = calls.get(index) ?? { name: "", arguments: "" };
        if (call.function?.name) entry.name += call.function.name;
        if (call.function?.arguments) entry.arguments += call.function.arguments;
        calls.set(index, entry);
      }
    }
  };
  if (raw.trimStart().startsWith("{")) {
    try {
      take(JSON.parse(raw));
    } catch {}
  } else {
    for (const line of raw.split("\n")) {
      const data = line.startsWith("data:") ? line.slice(5).trim() : "";
      if (!data || data === "[DONE]") continue;
      try {
        take(JSON.parse(data));
      } catch {}
    }
  }
  return { answer, toolCalls: [...calls.values()], promptTokens };
}

export async function startRecordingProxy(upstream = REAL_MODEL_ENDPOINT): Promise<RecordingProxy> {
  const target = new URL(upstream.endsWith("/") ? upstream : `${upstream}/`);
  assertLoopback(target);
  const exchanges: RealExchange[] = [];
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const started = Date.now();
      const payload = Buffer.concat(chunks);
      let body: Record<string, unknown> = {};
      try {
        body = payload.length ? JSON.parse(payload.toString("utf8")) : {};
      } catch {}
      // "/v1/chat/completions" -> upstream "<base>/chat/completions".
      const path = (request.url ?? "/").replace(/^\/v1\//u, "");
      const url = new URL(path, target);
      const headers = { ...request.headers, host: url.host };
      delete headers["content-length"];
      const upstreamRequest = httpRequest(
        url,
        { method: request.method, headers: { ...headers, "content-length": String(payload.length) } },
        (upstreamResponse) => {
          response.writeHead(upstreamResponse.statusCode ?? 502, upstreamResponse.headers);
          const answer: Buffer[] = [];
          upstreamResponse.on("data", (chunk: Buffer) => {
            answer.push(chunk);
            response.write(chunk);
          });
          upstreamResponse.on("end", () => {
            response.end();
            if (request.method === "POST" && typeof body.model === "string") {
              const exchange: RealExchange = {
                model: body.model,
                offersTools: Array.isArray(body.tools) && body.tools.length > 0,
                body,
                status: upstreamResponse.statusCode ?? 0,
                elapsedMs: Date.now() - started,
                ...parseAnswer(Buffer.concat(answer).toString("utf8")),
              };
              exchanges.push(exchange);
              // A live trace for long runs (one credential-free summary line per exchange).
              const trace = process.env.ORVLET_REAL_MODEL_TRACE;
              if (trace) appendFileSync(trace, `${JSON.stringify(summarize(exchange))}\n`);
            }
          });
        },
      );
      upstreamRequest.on("error", (error) => {
        if (!response.headersSent) response.writeHead(502, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: { message: String(error) } }));
      });
      upstreamRequest.end(payload);
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as { port: number }).port;
  return {
    port,
    baseUrl: `http://127.0.0.1:${port}/v1`,
    exchanges,
    close: () => new Promise<void>((done) => server.close(() => done())),
  };
}

export interface RealHomeOptions {
  /** The first id is the default model. */
  modelIds: string[];
  /** Model properties by model id (for example contextWindow, promptProfile). */
  properties?: Record<string, Record<string, unknown>>;
  prefix?: string;
}

/** An isolated home with one keyless local provider ("local") pointing at `proxyPort`. */
export async function createRealModelHome(proxyPort: number, options: RealHomeOptions): Promise<TestHome> {
  const home = await realpath(await mkdtemp(join(tmpdir(), options.prefix ?? "orvlet-real-model-")));
  const workspace = join(home, "project");
  await mkdir(join(home, ".orvlet", "v2"), { recursive: true });
  await mkdir(join(home, ".orvlet", "cli"), { recursive: true });
  await mkdir(workspace, { recursive: true });
  const config = {
    schemaVersion: 1,
    config: {
      providerConfigRules: {
        providerRules: [
          {
            providerId: "local",
            templateId: "local-openai-compatible",
            providerName: "Local",
            enabled: true,
            config: {
              group: "standard-personal",
              access: { type: "api-key" },
              api: { type: "openai-chat-completions", baseUrl: `http://127.0.0.1:${proxyPort}/v1` },
              personalModelIds: options.modelIds,
            },
          },
        ],
      },
      modelConfigRules: {
        providerModelRules: Object.entries(options.properties ?? {}).map(([modelId, properties]) => ({
          providerId: "local",
          modelId,
          config: { properties },
        })),
        manualProviderModelRules: [],
      },
      defaultModelSelection: { providerId: "local", modelId: options.modelIds[0] },
    },
  };
  await writeFile(join(home, ".orvlet", "v2", "provider_config.json"), JSON.stringify(config));
  return {
    home,
    workspace,
    env: isolatedEnv(home),
    cleanup: () => rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }),
  };
}

/** Writes a receipt when ORVLET_REAL_MODEL_RECEIPT_DIR is set; always returns the JSON text. */
export async function writeRealReceipt(name: string, receipt: unknown): Promise<string> {
  const text = `${JSON.stringify(receipt, null, 2)}\n`;
  const dir = process.env.ORVLET_REAL_MODEL_RECEIPT_DIR;
  if (dir) {
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, name), text);
  }
  return text;
}

/** A credential-free summary of an exchange for a receipt (no request body). */
export function summarize(exchange: RealExchange) {
  return {
    model: exchange.model,
    offersTools: exchange.offersTools,
    status: exchange.status,
    promptTokens: exchange.promptTokens,
    elapsedMs: exchange.elapsedMs,
    toolCalls: exchange.toolCalls,
    answer: exchange.answer.slice(0, 1200),
  };
}
