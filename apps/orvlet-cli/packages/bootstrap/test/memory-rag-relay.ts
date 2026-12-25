// Recording relay of the row 566 acceptance scenario (specs/agent-memory.md, "Real-model acceptance:
// cross-session memory and folder RAG"): forwards the agent's model requests unchanged to a loopback
// upstream and records each chat completion exchange for the receipt.
import { createServer, request as httpRequest, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";

/** A phrase of the production extraction prompt; it marks the memory extraction agent's requests. */
export const EXTRACTION_MARKER = "memory extraction subagent";

export function isLoopbackHost(hostname: string): boolean {
  return ["127.0.0.1", "localhost", "::1", "[::1]"].includes(hostname.toLowerCase());
}

export const textOf = (content: unknown): string =>
  typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content.map((part: { text?: unknown }) => (typeof part?.text === "string" ? part.text : "")).join("")
      : "";

/** Plain text of every message of a chat request, in order (tool calls as `name(arguments)`). */
export function requestPlainText(body: Record<string, unknown>): string {
  const messages = (body.messages ?? []) as Array<{ role?: string; content?: unknown; tool_calls?: Array<{ function?: { name?: string; arguments?: string } }> }>;
  return messages
    .map((message) => {
      const calls = (message.tool_calls ?? []).map((call) => `${call.function?.name ?? ""}(${call.function?.arguments ?? ""})`);
      return [`[${message.role ?? "?"}]`, textOf(message.content), ...calls].join("\n");
    })
    .join("\n\n");
}


// ---------------------------------------------------------------------------------------------
// Recording relay
// ---------------------------------------------------------------------------------------------

export interface RecordedExchange {
  index: number;
  startedAt: number;
  endedAt?: number;
  path: string;
  status?: number;
  /** `main` offers tools, `extraction` is the memory extraction agent, `side` offers none (titles). */
  kind: "main" | "extraction" | "side" | "other";
  stream: boolean;
  tools: string[];
  /** Plain text of the request's messages (requestPlainText). */
  request: string;
  responseText: string;
  responseToolCalls: Array<{ name: string; arguments: string }>;
}

export interface RecordingRelay {
  port: number;
  upstream: string;
  exchanges: RecordedExchange[];
  inFlight(): number;
  close(): Promise<void>;
}

function classify(body: Record<string, unknown>, plain: string): RecordedExchange["kind"] {
  if (plain.includes(EXTRACTION_MARKER)) return "extraction";
  return Array.isArray(body.tools) && body.tools.length > 0 ? "main" : "side";
}

/** Folds an OpenAI chat completion (one JSON body or SSE chunks) into text and tool calls. */
function foldCompletion(raw: string, exchange: RecordedExchange): void {
  const calls = new Map<number, { name: string; arguments: string }>();
  const take = (choice: { delta?: Record<string, unknown>; message?: Record<string, unknown> } | undefined) => {
    const part = choice?.delta ?? choice?.message;
    if (!part) return;
    if (typeof part.content === "string") exchange.responseText += part.content;
    for (const [position, call] of ((part.tool_calls ?? []) as Array<{ index?: number; function?: { name?: string; arguments?: string } }>).entries()) {
      const key = typeof call.index === "number" ? call.index : position;
      const entry = calls.get(key) ?? { name: "", arguments: "" };
      entry.name += call.function?.name ?? "";
      entry.arguments += call.function?.arguments ?? "";
      calls.set(key, entry);
    }
  };
  const trimmed = raw.trimStart();
  if (trimmed.startsWith("{")) {
    try {
      take((JSON.parse(trimmed) as { choices?: Array<Record<string, unknown>> }).choices?.[0]);
    } catch {
      // Not a chat completion; nothing to fold.
    }
  } else {
    for (const line of raw.split("\n")) {
      if (!line.startsWith("data:")) continue;
      const payload = line.slice(5).trim();
      if (!payload || payload === "[DONE]") continue;
      try {
        take((JSON.parse(payload) as { choices?: Array<Record<string, unknown>> }).choices?.[0]);
      } catch {
        // A partial or non-JSON event line is ignored.
      }
    }
  }
  exchange.responseToolCalls = [...calls.entries()].sort(([a], [b]) => a - b).map(([, call]) => call);
}

/**
 * Forwards every request unchanged to a loopback upstream (adding only `Authorization: Bearer`
 * when a token is given) and records each chat completion exchange. The agent's base URL is the
 * relay's `/v1`, mapped onto the upstream base path.
 */
export async function startRecordingRelay(upstream: URL, token?: string): Promise<RecordingRelay> {
  if (upstream.protocol !== "http:" || !isLoopbackHost(upstream.hostname)) {
    throw new Error(`The acceptance relay forwards only to an http loopback endpoint, not ${upstream.origin}.`);
  }
  const exchanges: RecordedExchange[] = [];
  let inFlight = 0;
  const basePath = upstream.pathname.replace(/\/$/u, "");
  const server: Server = createServer((req, res) => {
    inFlight += 1;
    let settled = false;
    const settle = () => {
      if (settled) return;
      settled = true;
      inFlight -= 1;
    };
    res.on("close", settle);
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const raw = Buffer.concat(chunks);
      let exchange: RecordedExchange | undefined;
      if (String(req.url).includes("/chat/completions")) {
        let body: Record<string, unknown> = {};
        try {
          body = JSON.parse(raw.toString("utf8") || "{}") as Record<string, unknown>;
        } catch {
          // Forwarded unchanged; the upstream answers it.
        }
        const plain = requestPlainText(body);
        exchange = {
          index: exchanges.length,
          startedAt: Date.now(),
          path: String(req.url),
          kind: classify(body, plain),
          stream: body.stream === true,
          tools: Array.isArray(body.tools) ? body.tools.map((tool: { function?: { name?: string } }) => tool.function?.name ?? "") : [],
          request: plain,
          responseText: "",
          responseToolCalls: [],
        };
        exchanges.push(exchange);
      }
      const path = `${basePath}${String(req.url).replace(/^\/v1(?=\/|$)/u, "")}`;
      const headers: IncomingHttpHeaders = { ...req.headers, host: upstream.host, ...(token ? { authorization: `Bearer ${token}` } : {}) };
      const forward = httpRequest(
        { host: upstream.hostname.replace(/^\[|\]$/gu, ""), port: upstream.port || 80, path, method: req.method, headers },
        (reply) => {
          res.writeHead(reply.statusCode ?? 502, reply.headers);
          const received: Buffer[] = [];
          reply.on("data", (chunk: Buffer) => {
            received.push(chunk);
            res.write(chunk);
          });
          reply.on("end", () => {
            if (exchange) {
              exchange.status = reply.statusCode ?? 0;
              exchange.endedAt = Date.now();
              foldCompletion(Buffer.concat(received).toString("utf8"), exchange);
            }
            res.end();
          });
          reply.on("error", () => res.destroy());
        },
      );
      forward.on("error", () => {
        if (exchange) {
          exchange.status = 502;
          exchange.endedAt = Date.now();
        }
        if (res.headersSent) res.destroy();
        else res.writeHead(502).end();
      });
      forward.end(raw);
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", () => done()));
  return {
    port: (server.address() as AddressInfo).port,
    upstream: upstream.origin + basePath,
    exchanges,
    inFlight: () => inFlight,
    close: () =>
      new Promise<void>((done) => {
        server.closeAllConnections();
        server.close(() => done());
      }),
  };
}

/** Resolves once no model request has been in flight for `quietMs` (at most `timeoutMs`). */
export async function waitForQuiet(relay: RecordingRelay, quietMs: number, timeoutMs: number): Promise<boolean> {
  const end = Date.now() + timeoutMs;
  let quietSince = relay.inFlight() === 0 ? Date.now() : 0;
  let seen = relay.exchanges.length;
  while (Date.now() < end) {
    await new Promise((done) => setTimeout(done, 100));
    if (relay.inFlight() > 0 || relay.exchanges.length !== seen) {
      seen = relay.exchanges.length;
      quietSince = 0;
      continue;
    }
    if (quietSince === 0) quietSince = Date.now();
    if (Date.now() - quietSince >= quietMs) return true;
  }
  return false;
}
