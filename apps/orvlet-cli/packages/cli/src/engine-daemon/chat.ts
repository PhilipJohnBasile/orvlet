// `orvlet engine chat` (specs/persistent-provider-hosts.md, "CLI parity"): a raw chat with the
// engine through the keeper's `chat` control method, with per-turn timing. The conversation is kept
// in memory only; nothing is written.
import { createInterface } from "node:readline";
import type { ProviderHostControl } from "@orvlet/shared/provider-host-control";
import type { Parsed } from "./args.js";

const CHAT_TIMEOUT_MS = 30 * 60_000;

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
  reasoning_content?: string;
}

export interface ChatUsage {
  promptTokens?: number;
  cachedPromptTokens?: number;
  completionTokens?: number;
}

/** Per-turn measurements. Times are the CLI's own, on the relayed stream. */
export interface ChatTurnStats {
  timeToFirstTokenMs?: number;
  tokensPerSecond?: number;
  promptTokens?: number;
  cachedPromptTokens?: number;
  outputTokens?: number;
  totalMs: number;
}

/** TTFT and decode tokens per second (tokens after the first over the time after it). Pure. */
export function chatTurnStats(input: { sentAt: number; firstTokenAt?: number; lastTokenAt?: number; endedAt: number; usage: ChatUsage }): ChatTurnStats {
  const { sentAt, firstTokenAt, lastTokenAt, endedAt, usage } = input;
  const decodeMs = firstTokenAt !== undefined && lastTokenAt !== undefined ? lastTokenAt - firstTokenAt : undefined;
  const output = usage.completionTokens;
  return {
    ...(firstTokenAt !== undefined ? { timeToFirstTokenMs: firstTokenAt - sentAt } : {}),
    ...(decodeMs !== undefined && decodeMs > 0 && output !== undefined && output > 1 ? { tokensPerSecond: (output - 1) / (decodeMs / 1000) } : {}),
    ...(usage.promptTokens !== undefined ? { promptTokens: usage.promptTokens } : {}),
    ...(usage.cachedPromptTokens !== undefined ? { cachedPromptTokens: usage.cachedPromptTokens } : {}),
    ...(output !== undefined ? { outputTokens: output } : {}),
    totalMs: endedAt - sentAt,
  };
}

/** One stats line. Pure. */
export function formatChatStats(stats: ChatTurnStats): string {
  const parts = [
    stats.timeToFirstTokenMs !== undefined ? `first token ${(stats.timeToFirstTokenMs / 1000).toFixed(2)} s` : "no text",
    ...(stats.tokensPerSecond !== undefined ? [`${stats.tokensPerSecond.toFixed(1)} tokens/s`] : []),
    ...(stats.promptTokens !== undefined
      ? [`prompt ${stats.promptTokens} tokens${stats.cachedPromptTokens ? ` (${stats.cachedPromptTokens} cached)` : ""}`]
      : []),
    ...(stats.outputTokens !== undefined ? [`output ${stats.outputTokens} tokens`] : []),
    `total ${(stats.totalMs / 1000).toFixed(2)} s`,
  ];
  return `[${parts.join(" | ")}]`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseUsage(value: unknown): ChatUsage {
  if (!isRecord(value)) return {};
  return {
    ...(typeof value.promptTokens === "number" ? { promptTokens: value.promptTokens } : {}),
    ...(typeof value.cachedPromptTokens === "number" ? { cachedPromptTokens: value.cachedPromptTokens } : {}),
    ...(typeof value.completionTokens === "number" ? { completionTokens: value.completionTokens } : {}),
  };
}

export interface ChatTurn {
  text: string;
  reasoning?: string;
  finishReason: string | null;
  usage: ChatUsage;
  stats: ChatTurnStats;
}

/** One turn: streams deltas to `onText` and returns the answer with its measurements. */
export async function chatTurn(
  control: ProviderHostControl,
  request: { model: string; messages: ChatMessage[]; maxTokens?: number; temperature?: number; excludeThinkingBlocks?: boolean; ttl?: number },
  onText: (text: string) => void,
  clock: () => number = () => performance.now(),
): Promise<ChatTurn> {
  const sentAt = clock();
  let firstTokenAt: number | undefined;
  let lastTokenAt: number | undefined;
  const result = await control.request("chat", { ...request }, CHAT_TIMEOUT_MS, (event) => {
    if (event.event !== "delta" && event.event !== "reasoning") return;
    if (typeof event.text !== "string" || event.text.length === 0) return;
    const now = clock();
    firstTokenAt ??= now;
    lastTokenAt = now;
    if (event.event === "delta") onText(event.text);
  });
  const endedAt = clock();
  const answer = isRecord(result) ? result : {};
  const usage = parseUsage(answer.usage);
  return {
    text: typeof answer.text === "string" ? answer.text : "",
    ...(typeof answer.reasoning === "string" && answer.reasoning ? { reasoning: answer.reasoning } : {}),
    finishReason: typeof answer.finishReason === "string" ? answer.finishReason : null,
    usage,
    stats: chatTurnStats({
      sentAt,
      ...(firstTokenAt !== undefined ? { firstTokenAt } : {}),
      ...(lastTokenAt !== undefined ? { lastTokenAt } : {}),
      endedAt,
      usage,
    }),
  };
}

async function readAll(stream: NodeJS.ReadableStream): Promise<string> {
  let text = "";
  for await (const chunk of stream) text += typeof chunk === "string" ? chunk : (chunk as Buffer).toString("utf8");
  return text;
}

/** Runs `orvlet engine chat` on an open control connection; returns the exit status. */
export async function runChat(input: {
  control: ProviderHostControl;
  parsed: Parsed;
  model: string;
  stdin: NodeJS.ReadableStream & { isTTY?: boolean };
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
}): Promise<number> {
  const { control, parsed, model, stdout, stderr } = input;
  const history: ChatMessage[] = parsed.system ? [{ role: "system", content: parsed.system }] : [];
  const options = {
    ...(parsed.maxTokens !== undefined ? { maxTokens: parsed.maxTokens } : {}),
    ...(parsed.excludeThinkingBlocks !== undefined ? { excludeThinkingBlocks: parsed.excludeThinkingBlocks } : {}),
    ...(parsed.temperature !== undefined ? { temperature: parsed.temperature } : {}),
  };
  let firstTurn = true;
  const turn = async (prompt: string) => {
    history.push({ role: "user", content: prompt });
    // The ttl applies to a load, so only the first turn carries it.
    const ttl = firstTurn && parsed.ttl !== undefined ? { ttl: parsed.ttl } : {};
    firstTurn = false;
    const answer = await chatTurn(control, { model, messages: history, ...options, ...ttl }, (text) => {
      if (!parsed.json) stdout.write(text);
    });
    history.push({ role: "assistant", content: answer.text, ...(answer.reasoning ? { reasoning_content: answer.reasoning } : {}) });
    if (parsed.json) stdout.write(`${JSON.stringify({ model, text: answer.text, finishReason: answer.finishReason, usage: answer.usage, stats: answer.stats })}\n`);
    else {
      stdout.write("\n");
      if (parsed.stats) stderr.write(`${formatChatStats(answer.stats)}\n`);
    }
  };
  if (parsed.prompt !== undefined || !input.stdin.isTTY) {
    const prompt = parsed.prompt ?? (await readAll(input.stdin)).trim();
    if (!prompt) {
      stderr.write("Nothing to send: give -p PROMPT or text on stdin.\n");
      return 2;
    }
    await turn(prompt);
    return 0;
  }
  stderr.write(`Chatting with ${model}. An empty line or /exit ends the chat; nothing is saved.\n`);
  const lines = createInterface({ input: input.stdin, output: stdout, terminal: true });
  let inputClosed = false;
  lines.once("close", () => { inputClosed = true; });
  try {
    lines.setPrompt("> ");
    lines.prompt();
    for await (const line of lines) {
      const prompt = line.trim();
      if (!prompt || prompt === "/exit") break;
      await turn(prompt);
      if (!inputClosed) lines.prompt();
    }
  } finally {
    lines.close();
  }
  return 0;
}
