// Test harness: loopback provider doubles for the prompt-cache rows (specs/prompt-cache-idle.md,
// specs/provider-cache-controls.md "Test-only cache surface doubles"; ledger row 1646).
// - `anthropic`: an Anthropic Messages server that emulates a prompt cache from the `cache_control`
//   marks it receives (5 minutes, or 1 hour when a mark asks for `ttl: 1h`; a hit refreshes the
//   lifetime) and reports `cache_read_input_tokens` / `cache_creation_input_tokens`.
// - `engine`: an OpenAI Chat Completions server that reports llama.cpp `timings` at a declared
//   prefill speed, as the Orvlet Engine does.
// - `plain`: an OpenAI Chat Completions server with neither.
// Sizes are counted from the bytes received (about four characters a token). Nothing here talks to
// a real provider; every figure is the double's own report and is labelled so in receipts.
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

type Json = Record<string, unknown>;

export interface DoubleStep {
  text: string;
  /** Wait this long before answering (to keep a turn running). */
  holdMs?: number;
}

export interface DoubleRequestRecord {
  at: number;
  path: string;
  /** An agent turn (offers tools and is not a compaction); others are titles and side requests. */
  turn: boolean;
  /** A compaction summary request (Orvlet's compaction prompt). */
  compaction: boolean;
  promptTokens: number;
  /** Anthropic double only: what it reported as read from / written to its emulated cache. */
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  marks?: number;
  ttls?: string[];
  /** Engine double only: the timings it reported. */
  timings?: { prompt_n: number; prompt_ms: number };
  /** The first 160 characters of the request's last user message. */
  lastUserText: string;
}

export interface PromptCacheDouble {
  readonly kind: "anthropic" | "engine" | "plain";
  readonly port: number;
  readonly origin: string;
  readonly requests: DoubleRequestRecord[];
  close(): Promise<void>;
}

const ANTHROPIC_DEFAULT_TTL_MS = 5 * 60_000;
const ANTHROPIC_EXTENDED_TTL_MS = 60 * 60_000;
const CHUNK_CHARS = 4_000;
const COMPACTION_SUMMARY =
  "<analysis>The user asked for answers and a long report.</analysis>\n<summary>The user asked for answers and a long report; both were given.</summary>";

function isRecord(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function marksOf(body: Json): { count: number; ttls: string[] } {
  let count = 0;
  const ttls = new Set<string>();
  const visit = (holder: unknown) => {
    if (!isRecord(holder) || !isRecord(holder.cache_control)) return;
    count += 1;
    ttls.add(typeof holder.cache_control.ttl === "string" ? holder.cache_control.ttl : "default");
  };
  for (const list of [body.system, body.tools]) if (Array.isArray(list)) list.forEach(visit);
  if (Array.isArray(body.messages)) {
    for (const message of body.messages) {
      visit(message);
      if (isRecord(message) && Array.isArray(message.content)) message.content.forEach(visit);
    }
  }
  return { count, ttls: [...ttls] };
}

/** The whole text of the request's last user message (Orvlet may add reminders around the prompt). */
export function lastUserMessageText(body: Json): string {
  const messages = Array.isArray(body.messages) ? (body.messages as Json[]) : [];
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!;
    if (message.role !== "user") continue;
    const content = message.content;
    const text = typeof content === "string"
      ? content
      : Array.isArray(content)
        ? content.map((part) => (isRecord(part) && typeof part.text === "string" ? part.text : "")).join(" ")
        : "";
    return text.replace(/\s+/gu, " ").trim();
  }
  return "";
}

function chunks(text: string): string[] {
  const parts: string[] = [];
  for (let index = 0; index < text.length; index += CHUNK_CHARS) parts.push(text.slice(index, index + CHUNK_CHARS));
  return parts.length > 0 ? parts : [""];
}

export async function startPromptCacheDouble(options: {
  kind: "anthropic" | "engine" | "plain";
  /** The model id the double reports. */
  model: string;
  /** Answers agent turns (requests that offer tools), in arrival order. */
  turn: (body: Json, index: number) => DoubleStep | Promise<DoubleStep>;
  /** Answers other requests (titles and side requests); default "Fixture title". Compaction
   * requests get a fixed `<analysis>`/`<summary>` answer. */
  side?: (body: Json) => string;
  /** Engine double: the prefill speed its timings report. */
  prefillTokensPerSecond?: number;
}): Promise<PromptCacheDouble> {
  const requests: DoubleRequestRecord[] = [];
  // Anthropic emulation: the cached prefix of each system+tools prompt and when it expires.
  const cache = new Map<string, { promptTokens: number; expiresAt: number }>();
  let turnIndex = 0;
  const server: Server = createServer((request, response) => {
    void handle(request, response).catch(() => response.destroy());
  });

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const parts: Buffer[] = [];
    for await (const part of request) parts.push(Buffer.from(part));
    const raw = Buffer.concat(parts).toString("utf8");
    const path = String(request.url);
    const isAnswerRoute = options.kind === "anthropic" ? path.endsWith("/messages") : path.endsWith("/chat/completions");
    if (!isAnswerRoute) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ object: "list", data: [{ id: options.model, object: "model", type: "model" }] }));
      return;
    }
    const body = JSON.parse(raw || "{}") as Json;
    // Orvlet's compaction prompt tells the model not to call tools (it may still offer them).
    const compaction = JSON.stringify(body.messages ?? []).includes("Do NOT call any tools");
    const turn = !compaction && Array.isArray(body.tools) && body.tools.length > 0;
    const promptTokens = Math.ceil(raw.length / 4);
    const step: DoubleStep = compaction
      ? { text: COMPACTION_SUMMARY }
      : turn
        ? await options.turn(body, turnIndex++)
        : { text: options.side?.(body) ?? "Fixture title" };
    const record: DoubleRequestRecord = { at: Date.now(), path, turn, compaction, promptTokens, lastUserText: lastUserMessageText(body).slice(0, 160) };
    requests.push(record);
    if (step.holdMs) await new Promise((done) => setTimeout(done, step.holdMs));
    if (options.kind === "anthropic") answerAnthropic(response, body, step, promptTokens, record);
    else answerChat(response, body, step, promptTokens, record);
  }

  function answerAnthropic(response: ServerResponse, body: Json, step: DoubleStep, promptTokens: number, record: DoubleRequestRecord): void {
    const marks = marksOf(body);
    const key = createHash("sha256").update(JSON.stringify([body.system ?? null, body.tools ?? null])).digest("hex");
    const now = Date.now();
    const entry = cache.get(key);
    const cached = marks.count > 0 && entry && now < entry.expiresAt ? Math.min(entry.promptTokens, promptTokens) : 0;
    const uncachedTail = Math.min(16, promptTokens - cached);
    const written = marks.count > 0 ? Math.max(0, promptTokens - cached - uncachedTail) : 0;
    if (marks.count > 0) {
      const ttlMs = marks.ttls.includes("1h") ? ANTHROPIC_EXTENDED_TTL_MS : ANTHROPIC_DEFAULT_TTL_MS;
      cache.set(key, { promptTokens, expiresAt: now + ttlMs });
    }
    Object.assign(record, { cacheReadTokens: cached, cacheWriteTokens: written, marks: marks.count, ttls: marks.ttls });
    const usage = {
      input_tokens: marks.count > 0 ? uncachedTail : promptTokens,
      cache_read_input_tokens: cached,
      cache_creation_input_tokens: written,
      output_tokens: 0,
    };
    response.writeHead(200, { "content-type": "text/event-stream" });
    const send = (event: string, data: Json) => response.write(`event: ${event}\ndata: ${JSON.stringify({ type: event, ...data })}\n\n`);
    send("message_start", {
      message: { id: `msg_${requests.length}`, type: "message", role: "assistant", model: options.model, content: [], stop_reason: null, stop_sequence: null, usage },
    });
    send("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
    for (const part of chunks(step.text)) send("content_block_delta", { index: 0, delta: { type: "text_delta", text: part } });
    send("content_block_stop", { index: 0 });
    send("message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: Math.ceil(step.text.length / 4) } });
    send("message_stop", {});
    response.end();
  }

  function answerChat(response: ServerResponse, body: Json, step: DoubleStep, promptTokens: number, record: DoubleRequestRecord): void {
    const completionTokens = Math.ceil(step.text.length / 4);
    const usage = { prompt_tokens: promptTokens, completion_tokens: completionTokens, total_tokens: promptTokens + completionTokens };
    const speed = options.kind === "engine" ? options.prefillTokensPerSecond : undefined;
    const timings = speed
      ? { prompt_n: promptTokens, prompt_ms: (promptTokens / speed) * 1_000, predicted_n: completionTokens, predicted_ms: completionTokens * 10 }
      : undefined;
    if (timings) record.timings = { prompt_n: timings.prompt_n, prompt_ms: timings.prompt_ms };
    const base = { id: `chatcmpl-${requests.length}`, created: 1, model: options.model };
    if (!body.stream) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({
        ...base,
        object: "chat.completion",
        choices: [{ index: 0, message: { role: "assistant", content: step.text }, finish_reason: "stop" }],
        usage,
        ...(timings ? { timings } : {}),
      }));
      return;
    }
    response.writeHead(200, { "content-type": "text/event-stream" });
    const send = (payload: Json) => response.write(`data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", ...payload })}\n\n`);
    chunks(step.text).forEach((part, index) =>
      send({ choices: [{ index: 0, delta: index === 0 ? { role: "assistant", content: part } : { content: part }, finish_reason: null }] }),
    );
    send({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }], ...(timings ? { timings } : {}) });
    send({ choices: [], usage });
    response.end("data: [DONE]\n\n");
  }

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("the double has no port");
  return {
    kind: options.kind,
    port: address.port,
    origin: `http://127.0.0.1:${address.port}`,
    requests,
    close: () =>
      new Promise((done) => {
        server.closeAllConnections();
        server.close(() => done());
      }),
  };
}

/** A long answer (about `tokens` tokens at four characters each) that grows the task's context. */
// Deterministic pseudo-random words from a large syllable vocabulary: a templated line repeated
// thousands of times trips the runner's repetition guard (packages/shared/src/stream-quality-guard.ts)
// and the turn ends with no text, so the report varies every word.
export function longReport(tokens: number): string {
  const consonants = "bcdfghjklmnprstvwz";
  const vowels = "aeiou";
  let seed = 1_646;
  const next = () => {
    seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
    return seed;
  };
  const word = () => {
    const syllables = 2 + (next() % 3);
    let text = "";
    for (let index = 0; index < syllables; index += 1) text += consonants[next() % consonants.length]! + vowels[next() % vowels.length]!;
    return text;
  };
  const lines: string[] = [];
  let length = 0;
  for (let index = 1; length < tokens * 4; index += 1) {
    const words = Array.from({ length: 8 + (next() % 5) }, word).join(" ");
    const line = `Section ${index}: ${words}.\n`;
    lines.push(line);
    length += line.length;
  }
  return lines.join("");
}
