// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Engine detection and timing for `orvlet bench compare` (ledger row 2128, specs/flint-model-library.md):
// loopback OpenAI-compatible servers only; a key is read only from an environment variable the user names.
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appBenchPrompt } from "./engine-daemon/app-bench.js";

export const BENCH_ENGINE_CANDIDATES: readonly BenchEngineCandidate[] = [
  { id: "ollama", name: "Ollama", baseUrl: "http://127.0.0.1:11434/v1" },
  { id: "lm-studio", name: "LM Studio", baseUrl: "http://127.0.0.1:1234/v1" },
  { id: "llama.cpp", name: "llama.cpp or MLX LM server", baseUrl: "http://127.0.0.1:8080/v1" },
  { id: "port-8000", name: "vLLM, oMLX, Rapid-MLX, MTPLX or Kapitsa", baseUrl: "http://127.0.0.1:8000/v1" },
  { id: "osaurus", name: "Osaurus or Atomic Chat", baseUrl: "http://127.0.0.1:1337/v1" },
  { id: "mlx-serve", name: "mlx-serve", baseUrl: "http://127.0.0.1:11234/v1" },
  { id: "rec", name: "rec (Recursive Flint)", baseUrl: "http://127.0.0.1:11500/v1" },
];

export interface BenchEngineCandidate {
  readonly id: string;
  readonly name: string;
  /** The OpenAI-compatible base URL, ending in `/v1`. */
  readonly baseUrl: string;
}

export interface BenchRun {
  readonly promptTokens: number | null;
  readonly outputTokens: number | null;
  /** True when the engine reported no usage and the counts are characters / 4. */
  readonly estimated: boolean;
  readonly firstTextMs: number | null;
  readonly decodeMs: number | null;
  readonly prefillTokensPerSecond: number | null;
  readonly decodeTokensPerSecond: number | null;
  readonly peakMemoryBytes: number | null;
}

export interface BenchEngineResult {
  readonly candidate: BenchEngineCandidate;
  readonly model: string | null;
  readonly status: "measured" | "needs-key" | "no-chat-model" | "failed";
  readonly detail?: string;
  readonly runs: readonly BenchRun[];
}

export interface BenchOptions {
  readonly promptTokens: number;
  readonly maxTokens: number;
  readonly runs: number;
  /** Per-engine model choice; absent means the first chat model the engine lists. */
  readonly models: ReadonlyMap<string, string>;
  /** Per-engine environment variable name holding its bearer key. */
  readonly keyVariables: ReadonlyMap<string, string>;
  readonly env: NodeJS.ProcessEnv;
  readonly fetchImpl?: typeof fetch;
  /** Samples the peak resident memory of the process tree serving `port` while a run is in flight. */
  readonly memorySampler?: (port: number) => Promise<MemorySampler | null>;
  readonly now?: () => number;
  readonly requestTimeoutMs?: number;
}

export interface MemorySampler {
  /** Stops sampling and returns the largest process-tree resident size seen, or null when none was read. */
  stop(): Promise<number | null>;
}

interface Listing {
  readonly status: "ok" | "needs-key" | "absent";
  readonly models: readonly string[];
}

async function listModels(candidate: BenchEngineCandidate, options: BenchOptions): Promise<Listing> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const key = keyFor(candidate, options);
  try {
    const response = await fetchImpl(`${candidate.baseUrl}/models`, {
      headers: { accept: "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}) },
      signal: AbortSignal.timeout(1_500),
    });
    if (response.status === 401 || response.status === 403) return { status: "needs-key", models: [] };
    if (!response.ok) return { status: "absent", models: [] };
    const body = (await response.json()) as { data?: Array<{ id?: unknown }>; models?: Array<{ name?: unknown; model?: unknown }> };
    const ids = (body.data ?? []).map((entry) => entry.id).filter((id): id is string => typeof id === "string");
    for (const entry of body.models ?? []) {
      const id = typeof entry.model === "string" ? entry.model : entry.name;
      if (typeof id === "string" && !ids.includes(id)) ids.push(id);
    }
    return { status: "ok", models: ids };
  } catch {
    return { status: "absent", models: [] };
  }
}

function keyFor(candidate: BenchEngineCandidate, options: BenchOptions): string | undefined {
  const variable = options.keyVariables.get(candidate.id);
  const value = variable ? options.env[variable] : undefined;
  return value && value.length > 0 ? value : undefined;
}

const NOT_CHAT = /embed|rerank|whisper|tts|clip|vae/iu;

export async function compareEngines(
  candidates: readonly BenchEngineCandidate[],
  options: BenchOptions,
  log: (line: string) => void = () => {},
): Promise<BenchEngineResult[]> {
  const listings = await Promise.all(candidates.map(async (candidate) => ({ candidate, listing: await listModels(candidate, options) })));
  const results: BenchEngineResult[] = [];
  // Engines run one at a time so they never compete for the GPU while being timed.
  for (const { candidate, listing } of listings) {
    if (listing.status === "absent") continue;
    if (listing.status === "needs-key") {
      results.push({
        candidate,
        model: null,
        status: "needs-key",
        detail: `${candidate.name} is running but needs a key. Put it in an environment variable and pass --key ${candidate.id}=<VARIABLE>.`,
        runs: [],
      });
      continue;
    }
    const model = options.models.get(candidate.id) ?? listing.models.find((id) => !NOT_CHAT.test(id));
    if (!model) {
      results.push({ candidate, model: null, status: "no-chat-model", detail: `${candidate.name} lists no chat model.`, runs: [] });
      continue;
    }
    log(`Measuring ${candidate.name} (${model}) at ${candidate.baseUrl}`);
    try {
      // One short warm-up loads the model and compiles kernels; it is discarded.
      await measureOnce(candidate, model, { ...options, promptTokens: 64, maxTokens: 8 });
      const runs: BenchRun[] = [];
      for (let index = 0; index < options.runs; index += 1) runs.push(await measureOnce(candidate, model, options));
      results.push({ candidate, model, status: "measured", runs });
    } catch (error) {
      results.push({ candidate, model, status: "failed", detail: error instanceof Error ? error.message : String(error), runs: [] });
    }
  }
  return results;
}

/** One streamed chat turn on a fresh prompt (a unique nonce, so no engine can reuse a cached prefix). */
export async function measureOnce(candidate: BenchEngineCandidate, model: string, options: BenchOptions): Promise<BenchRun> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const now = options.now ?? (() => performance.now());
  const key = keyFor(candidate, options);
  const prompt = appBenchPrompt(options.promptTokens, randomUUID());
  const port = Number(new URL(candidate.baseUrl).port || 80);
  const sampler = options.memorySampler ? await options.memorySampler(port) : await sampleProcessTree(port);
  const start = now();
  let firstTextAt: number | null = null;
  let lastTextAt: number | null = null;
  let characters = 0;
  let usage: { prompt?: number; completion?: number } | undefined;
  try {
    const response = await fetchImpl(`${candidate.baseUrl}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}) },
      body: JSON.stringify({
        model,
        messages: [{ role: "user", content: prompt }],
        stream: true,
        stream_options: { include_usage: true },
        temperature: 0,
        max_tokens: options.maxTokens,
      }),
      signal: AbortSignal.timeout(options.requestTimeoutMs ?? 30 * 60_000),
    });
    if (!response.ok || !response.body) throw new Error(`${candidate.name} answered HTTP ${response.status}.`);
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let newline = buffer.indexOf("\n");
      while (newline >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf("\n");
        if (!line.startsWith("data:")) continue;
        const payload = line.slice(5).trim();
        if (payload === "[DONE]" || payload === "") continue;
        let event: {
          choices?: Array<{ delta?: { content?: unknown; reasoning_content?: unknown; reasoning?: unknown } }>;
          usage?: { prompt_tokens?: unknown; completion_tokens?: unknown } | null;
        };
        try {
          event = JSON.parse(payload) as typeof event;
        } catch {
          continue;
        }
        const delta = event.choices?.[0]?.delta;
        const text = [delta?.content, delta?.reasoning_content, delta?.reasoning].find((piece): piece is string => typeof piece === "string" && piece.length > 0);
        if (text) {
          const at = now();
          firstTextAt ??= at;
          lastTextAt = at;
          characters += text.length;
        }
        if (event.usage && typeof event.usage === "object") {
          usage = {
            ...(typeof event.usage.prompt_tokens === "number" ? { prompt: event.usage.prompt_tokens } : {}),
            ...(typeof event.usage.completion_tokens === "number" ? { completion: event.usage.completion_tokens } : {}),
          };
        }
      }
    }
  } finally {
    // The sampler is stopped below so a failed request still releases its timer.
  }
  const peak = sampler ? await sampler.stop() : null;
  if (firstTextAt === null) throw new Error(`${candidate.name} streamed no text.`);
  const estimated = usage?.completion === undefined || usage.prompt === undefined;
  const promptTokens = usage?.prompt ?? Math.ceil(prompt.length / 4);
  const outputTokens = usage?.completion ?? Math.max(1, Math.ceil(characters / 4));
  const firstTextMs = firstTextAt - start;
  const decodeMs = lastTextAt !== null && lastTextAt > firstTextAt ? lastTextAt - firstTextAt : null;
  return {
    promptTokens,
    outputTokens,
    estimated,
    firstTextMs,
    decodeMs,
    prefillTokensPerSecond: firstTextMs > 0 ? promptTokens / (firstTextMs / 1000) : null,
    decodeTokensPerSecond: decodeMs !== null && outputTokens > 1 ? (outputTokens - 1) / (decodeMs / 1000) : null,
    peakMemoryBytes: peak,
  };
}

function run(command: string, args: readonly string[]): Promise<string> {
  return new Promise((resolveRun, rejectRun) => {
    execFile(command, [...args], { timeout: 5_000, maxBuffer: 8 << 20 }, (error, stdout) => (error ? rejectRun(error) : resolveRun(stdout)));
  });
}

/** Resident memory of the process serving `port` and everything it started, sampled twice a second. */
export async function sampleProcessTree(port: number): Promise<MemorySampler | null> {
  let root: number | undefined;
  try {
    const listening = (await run("/usr/sbin/lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-t"])).split(/\s+/u).find((token) => /^\d+$/u.test(token));
    root = listening === undefined ? undefined : Number(listening);
  } catch {
    return null;
  }
  if (root === undefined) return null;
  const rootPid = root;
  let peak: number | null = null;
  let stopped = false;
  const take = async () => {
    try {
      const rows = (await run("/bin/ps", ["-A", "-o", "pid=,ppid=,rss="])).split("\n");
      const children = new Map<number, number[]>();
      const rss = new Map<number, number>();
      for (const row of rows) {
        const [pid, ppid, kib] = row.trim().split(/\s+/u).map(Number);
        if (pid === undefined || ppid === undefined || kib === undefined || Number.isNaN(pid)) continue;
        rss.set(pid, kib * 1024);
        children.set(ppid, [...(children.get(ppid) ?? []), pid]);
      }
      let total = 0;
      const stack = [rootPid];
      const seen = new Set<number>();
      while (stack.length > 0) {
        const pid = stack.pop()!;
        if (seen.has(pid)) continue;
        seen.add(pid);
        total += rss.get(pid) ?? 0;
        stack.push(...(children.get(pid) ?? []));
      }
      if (total > 0) peak = Math.max(peak ?? 0, total);
    } catch {
      // A failed sample leaves the previous peak; the report says when none was read.
    }
  };
  await take();
  const timer = setInterval(() => void (stopped || take()), 500);
  return {
    async stop() {
      stopped = true;
      clearInterval(timer);
      await take();
      return peak;
    },
  };
}
