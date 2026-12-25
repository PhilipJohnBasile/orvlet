// Row 1945 (specs/tensorfold-family-parity.md): the real Orvlet Engine loads, chats, streams and
// tool-calls for the model families TensorFold supports, using only model files already on this Mac.
// Opt-in: needs a built engine and a model home; nothing is downloaded.
//   ORVLET_ENGINE_TEST_MODEL_HOME=<home> [ORVLET_ENGINE_TEST_BINARY=<orvlet-engine>] \
//   [ORVLET_ROW1945_RECEIPT=<receipt.json>] \
//   pnpm exec tsx --test tests/orvlet-engine-family-parity-row1945.test.ts
// A family with no local checkpoint is recorded as a gap in the receipt, never as a pass.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { startOrvletEngineProcess } from "../packages/desktop/src/main/orvletEngineProcess.ts";

const modelsDirectory = process.env.ORVLET_ENGINE_TEST_MODEL_HOME;
const binary = process.env.ORVLET_ENGINE_TEST_BINARY ?? join(process.cwd(), "packages/desktop/native/orvlet-engine/.build/release/orvlet-engine");
const receiptPath = process.env.ORVLET_ROW1945_RECEIPT;
const TOKEN = "19".repeat(32);
const skip = !modelsDirectory ? "set ORVLET_ENGINE_TEST_MODEL_HOME" : !existsSync(binary) ? `no engine binary at ${binary}` : false;

interface Entry {
  family: "qwen3" | "qwen3_5" | "lfm2" | "nemotron_h" | "glm4";
  label: string;
  /** Id prefixes tried in order; the first listed model wins. */
  candidates: string[];
  quantization: string;
  /** A family passes when at least one required entry passes all four steps. */
  requireToolCall: boolean;
}

const ENTRIES: Entry[] = [
  { family: "qwen3", label: "qwen3-8b-mlx4", candidates: ["mlx-community/Qwen3-8B-4bit", "mlx-community/Qwen3-4B-Instruct-2507-4bit", "mlx-community/Qwen3-0.6B-4bit"], quantization: "MLX affine 4-bit", requireToolCall: true },
  { family: "qwen3", label: "qwen3-0.6b-gguf-q8", candidates: ["Qwen/Qwen3-0.6B-GGUF"], quantization: "GGUF Q8_0 (llama.cpp)", requireToolCall: false },
  { family: "qwen3_5", label: "qwen3.5-0.8b", candidates: ["Qwen/Qwen3.5-0.8B", "mlx-community/Qwen3.5-0.8B-4bit"], quantization: "MLX (safetensors on disk)", requireToolCall: true },
  { family: "qwen3_5", label: "qwen3.5-4b-mtplx", candidates: ["Youssofal/Qwen3.5-4B-MTPLX-Optimized-Speed"], quantization: "MLX affine 4-bit with MTP head", requireToolCall: false },
  { family: "lfm2", label: "lfm2-350m", candidates: ["mlx-community/LFM2-350M-4bit", "mlx-community/LFM2-VL-450M-4bit"], quantization: "MLX affine 4-bit", requireToolCall: true },
  { family: "nemotron_h", label: "nemotron-h", candidates: ["nvidia/Nemotron", "Nemotron", "nemotron"], quantization: "MLX affine 4-bit / oQ", requireToolCall: true },
  { family: "glm4", label: "glm4-family", candidates: ["zai-org/GLM", "GLM-", "glm"], quantization: "MLX affine 4-bit", requireToolCall: true },
];

type Json = Record<string, any>;

async function api(port: number, path: string, body?: unknown): Promise<{ status: number; json: Json }> {
  const response = await fetch(`http://127.0.0.1:${port}${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, json: (await response.json()) as Json };
}

function findModel(listing: Array<{ id: string }>, candidates: string[]): string | undefined {
  for (const candidate of candidates) {
    // The same folder appears as `org/model` from the HF cache and `orvlet/org--model` from the
    // Orvlet models folder; both are the same real weights.
    const orvletId = `orvlet/${candidate.replace("/", "--")}`;
    const found = listing.find((model) => model.id === candidate || model.id.startsWith(`${candidate}/`) || model.id === orvletId || model.id.startsWith(`${orvletId}/`));
    if (found) return found.id;
  }
  return undefined;
}

const weatherTool = {
  type: "function",
  function: {
    name: "get_weather",
    description: "Current weather for a city.",
    parameters: { type: "object", additionalProperties: false, required: ["city"], properties: { city: { type: "string" } } },
  },
};

async function runEntry(port: number, model: string): Promise<Json> {
  const loadedAt = performance.now();
  const load = await fetch(`http://127.0.0.1:${port}/api/ps`, { headers: { authorization: `Bearer ${TOKEN}` } });
  assert.equal(load.status, 200);
  const loadRequest = await api(port, "/v1/chat/completions", { model, max_tokens: 4, temperature: 0, messages: [{ role: "user", content: "Hi" }] });
  assert.equal(loadRequest.status, 200, JSON.stringify(loadRequest.json));
  const loadSeconds = (performance.now() - loadedAt) / 1000;
  const ps = await api(port, "/api/ps");
  const resident = (ps.json.models as Array<{ name: string; size: number }>).find((entry) => entry.name === model);
  assert.ok(resident && resident.size > 0, `${model} is resident with a weight size`);

  const chatStarted = performance.now();
  const chat = await api(port, "/v1/chat/completions", {
    model,
    max_tokens: 24,
    temperature: 0,
    messages: [{ role: "user", content: "Reply with one short sentence about the sea." }],
  });
  assert.equal(chat.status, 200, JSON.stringify(chat.json));
  const chatText = String(chat.json.choices?.[0]?.message?.content ?? "").trim();
  assert.ok(chatText.length > 0, "a non-streamed reply has text");
  assert.ok((chat.json.usage?.prompt_tokens ?? 0) > 0 && (chat.json.usage?.completion_tokens ?? 0) > 0, "usage reports both token counts");
  const chatSeconds = (performance.now() - chatStarted) / 1000;

  const streamStarted = performance.now();
  const streamResponse = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
    method: "POST",
    headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify({
      model,
      max_tokens: 24,
      temperature: 0,
      stream: true,
      stream_options: { include_usage: true },
      messages: [{ role: "user", content: "Count from one to five." }],
    }),
  });
  assert.equal(streamResponse.status, 200);
  const reader = streamResponse.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let deltas = 0;
  let streamText = "";
  let streamTokens = 0;
  let finishReason: string | null = null;
  let firstDelta: number | undefined;
  let lastDelta: number | undefined;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let index: number;
    while ((index = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (!line.startsWith("data: ") || line === "data: [DONE]") continue;
      const chunk = JSON.parse(line.slice(6)) as Json;
      const content = chunk.choices?.[0]?.delta?.content;
      if (typeof content === "string" && content.length > 0) {
        deltas += 1;
        streamText += content;
        firstDelta ??= performance.now();
        lastDelta = performance.now();
      }
      if (chunk.choices?.[0]?.finish_reason) finishReason = String(chunk.choices[0].finish_reason);
      if (typeof chunk.usage?.completion_tokens === "number") streamTokens = chunk.usage.completion_tokens;
    }
  }
  assert.ok(deltas >= 2, `the stream delivered ${deltas} content deltas`);
  assert.ok(streamText.trim().length > 0, "the streamed reply has text");
  assert.ok(finishReason !== null, "the stream reports a finish reason");
  assert.ok(streamTokens > 1, "the stream reports completion tokens");
  const decodeSeconds = lastDelta !== undefined && firstDelta !== undefined ? (lastDelta - firstDelta) / 1000 : 0;
  const streamSeconds = (performance.now() - streamStarted) / 1000;

  const toolStarted = performance.now();
  const tool = await api(port, "/v1/chat/completions", {
    model,
    max_tokens: 128,
    temperature: 0,
    tools: [weatherTool],
    tool_choice: "auto",
    messages: [{ role: "user", content: "What is the weather in Paris? Call get_weather with city Paris." }],
  });
  const toolSeconds = (performance.now() - toolStarted) / 1000;
  const call = (tool.json.choices?.[0]?.message?.tool_calls as Json[] | undefined)?.[0];
  const name = call?.function?.name as string | undefined;
  let argumentsValue: unknown = null;
  try {
    argumentsValue = typeof call?.function?.arguments === "string" ? JSON.parse(call.function.arguments) : call?.function?.arguments;
  } catch {
    argumentsValue = null;
  }
  return {
    model,
    loadSeconds: Math.round(loadSeconds * 10) / 10,
    residentBytes: resident.size,
    chatSeconds: Math.round(chatSeconds * 10) / 10,
    chatPromptTokens: chat.json.usage?.prompt_tokens ?? null,
    chatCompletionTokens: chat.json.usage?.completion_tokens ?? null,
    chatText: chatText.slice(0, 160),
    streamSeconds: Math.round(streamSeconds * 10) / 10,
    streamDeltas: deltas,
    streamCompletionTokens: streamTokens,
    streamDecodeTokensPerSecond: decodeSeconds > 0 ? Math.round(((streamTokens - 1) / decodeSeconds) * 10) / 10 : null,
    streamFinishReason: finishReason,
    toolSeconds: Math.round(toolSeconds * 10) / 10,
    toolName: name ?? null,
    toolArguments: argumentsValue,
    toolFinishReason: tool.json.choices?.[0]?.finish_reason ?? null,
  };
}

test("the engine loads, chats, streams and tool-calls for the TensorFold families with local weights", { skip, timeout: 1_500_000 }, async (t) => {
  const state = await mkdtemp(join(tmpdir(), "orvlet-row1945-"));
  t.after(() => rm(state, { recursive: true, force: true }));
  const engine = await startOrvletEngineProcess({
    executablePath: binary,
    token: TOKEN,
    engineOptions: { home: process.env.HOME ?? modelsDirectory!, modelsDirectory: modelsDirectory!, stateDirectory: state, promptReuse: false, idleUnloadSeconds: 0 },
    logger: { info() {}, warn() {} },
    startTimeoutMs: 60_000,
  });
  t.after(() => engine.stop());
  const listing = (await engine.request("listModels", { refresh: true }, { timeoutMs: 120_000 })) as Array<{ id: string }>;
  const results: Json[] = [];
  const missingFamilies = new Set<string>();
  for (const entry of ENTRIES) {
    const model = findModel(listing, entry.candidates);
    if (!model) {
      missingFamilies.add(entry.family);
      results.push({ label: entry.label, family: entry.family, quantization: entry.quantization, present: false });
      continue;
    }
    const result = await runEntry(engine.port, model);
    const toolPassed = result.toolName === "get_weather";
    const passed = toolPassed || !entry.requireToolCall;
    if (entry.requireToolCall && !toolPassed) t.diagnostic(`${entry.label}: tool call missing (${String(result.toolFinishReason)})`);
    t.diagnostic(`${entry.label}: ${passed ? "passed" : "failed"} load ${result.loadSeconds}s, stream ${result.streamDeltas} deltas, tool ${String(result.toolName)}`);
    results.push({ label: entry.label, family: entry.family, quantization: entry.quantization, present: true, passed, ...result });
    assert.ok(passed, `${entry.label}: the family required a get_weather tool call`);
  }
  const families = [...new Set(ENTRIES.map((entry) => entry.family))];
  const familyVerdicts = Object.fromEntries(
    families.map((family) => {
      const present = results.filter((result) => result.family === family && result.present);
      return [family, missingFamilies.has(family) ? "missing" : present.some((result) => result.passed) ? "pass" : "fail"];
    }),
  );
  const receipt = {
    row: 1945,
    date: new Date().toISOString(),
    engine: binary,
    home: process.env.HOME ?? null,
    modelsDirectory,
    modelsListed: listing.map((model) => model.id),
    families: familyVerdicts,
    results,
    verdict: families.every((family) => familyVerdicts[family] === "pass") ? "HAVE" : "PARTIAL",
  };
  t.diagnostic(JSON.stringify({ families: familyVerdicts, verdict: receipt.verdict }));
  if (receiptPath) await writeFile(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`);
});
