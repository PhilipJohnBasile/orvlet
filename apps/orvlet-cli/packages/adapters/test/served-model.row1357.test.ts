// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/served-model.row1357.test.ts
// specs/model-cost-and-budgets.md "/session", "Served model" (row 1357): the model an OpenAI-compatible
// server reports in `model` reaches provider metadata, streamed and not, against a scripted local
// server that reports a GGUF path as llama.cpp's llama-server 0.6 does; the path is reduced to its file name.
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { generateText, streamText } from "ai";
import { normalizeServedModelId, servedModelMetadataExtractor } from "../src/model/served-model.ts";

const REPORTED = "/Users/someone/.cache/huggingface/hub/models--bartowski--Llama-3.2-1B-Instruct-GGUF/snapshots/067b/Llama-3.2-1B-Instruct-Q4_K_M.gguf";

async function scriptedServer(reported: string | undefined): Promise<{ baseURL: string; close(): Promise<void> }> {
  const server: Server = createServer((request, response) => {
    let raw = "";
    request.on("data", (chunk: Buffer) => (raw += chunk.toString("utf8")));
    request.on("end", () => {
      const body = JSON.parse(raw) as { stream?: boolean };
      const base = { id: "chatcmpl-1", created: 1, ...(reported === undefined ? {} : { model: reported }) };
      if (!body.stream) {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ ...base, object: "chat.completion",
          choices: [{ index: 0, message: { role: "assistant", content: "Blue" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 20, completion_tokens: 1, total_tokens: 21 } }));
        return;
      }
      response.writeHead(200, { "content-type": "text/event-stream" });
      const chunk = (payload: object) => response.write(`data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", ...payload })}\n\n`);
      chunk({ choices: [{ index: 0, delta: { role: "assistant", content: "Bl" }, finish_reason: null }] });
      chunk({ choices: [{ index: 0, delta: { content: "ue" }, finish_reason: null }] });
      chunk({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
      chunk({ choices: [], usage: { prompt_tokens: 20, completion_tokens: 1, total_tokens: 21 } });
      response.end("data: [DONE]\n\n");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    baseURL: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
    close: () => new Promise((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }),
  };
}

test("the reported model is read from the answer and from the stream, as a file name", async () => {
  const server = await scriptedServer(REPORTED);
  try {
    const provider = createOpenAICompatible({ name: "local", baseURL: server.baseURL, metadataExtractor: servedModelMetadataExtractor });
    const expected = { modelId: "Llama-3.2-1B-Instruct-Q4_K_M.gguf" };
    const answered = await generateText({ model: provider("fixture-model"), prompt: "sky?" });
    assert.equal(answered.text, "Blue");
    assert.deepEqual(answered.providerMetadata?.orvletServedModel, expected);
    const streamed = streamText({ model: provider("fixture-model"), prompt: "sky?" });
    let text = "";
    for await (const delta of streamed.textStream) text += delta;
    assert.equal(text, "Blue");
    assert.deepEqual((await streamed.providerMetadata)?.orvletServedModel, expected);
    assert.ok(!JSON.stringify(await streamed.providerMetadata).includes("/Users/someone"), "no home-folder path is kept");
  } finally {
    await server.close();
  }
});

test("a server that reports no model adds nothing", async () => {
  const server = await scriptedServer(undefined);
  try {
    const provider = createOpenAICompatible({ name: "local", baseURL: server.baseURL, metadataExtractor: servedModelMetadataExtractor });
    const streamed = streamText({ model: provider("fixture-model"), prompt: "sky?" });
    for await (const _delta of streamed.textStream) void _delta;
    assert.equal((await streamed.providerMetadata)?.orvletServedModel, undefined);
  } finally {
    await server.close();
  }
});

test("reported values are normalized before they are stored", () => {
  assert.equal(normalizeServedModelId("llama-3.2-1b-instruct"), "llama-3.2-1b-instruct");
  assert.equal(normalizeServedModelId("meta-llama/Llama-3.2-1B-Instruct"), "meta-llama/Llama-3.2-1B-Instruct", "a repository ID keeps its slash");
  assert.equal(normalizeServedModelId(REPORTED), "Llama-3.2-1B-Instruct-Q4_K_M.gguf");
  assert.equal(normalizeServedModelId("C:\\models\\qwen.gguf"), "qwen.gguf");
  assert.equal(normalizeServedModelId("~/models/qwen.gguf"), "qwen.gguf");
  assert.equal(normalizeServedModelId("  gpt-oss\u0007-20b \n"), "gpt-oss-20b");
  assert.equal(normalizeServedModelId(""), undefined);
  assert.equal(normalizeServedModelId("   "), undefined);
  assert.equal(normalizeServedModelId("x".repeat(201)), undefined);
  assert.equal(normalizeServedModelId(42), undefined);
  assert.equal(normalizeServedModelId(null), undefined);
});

// Verifier probes (p1357-wf round 3): every path-like or home-revealing value is stored only as a
// plain model file or name, or not at all; hidden (format) and control characters are removed.
test("paths, URLs, home folders and variables never reach storage as anything but a plain model file", () => {
  const cases: [string, string | undefined][] = [
    ["file:///Users/testuser/.cache/models/x.gguf", "x.gguf"],
    ["file://localhost/Users/testuser/models/x%20y.gguf", "x y.gguf"],
    ["FILE:/Users/testuser/x.gguf", "x.gguf"],
    ["file:///Users/testuser/", undefined],
    ["../../Users/testuser/models/x.gguf", "x.gguf"],
    ["./models/x.gguf", "x.gguf"],
    ["Users/user/models/x.gguf", "x.gguf"],
    ["Users/user", undefined],
    ["home/user", undefined],
    ["~alice/models/x.gguf", "x.gguf"],
    ["~alice", undefined],
    ["~", undefined],
    ["$HOME/models/x.gguf", "x.gguf"],
    ["${HOME}/models/x.gguf", "x.gguf"],
    ["$HOME", undefined],
    ["%USERPROFILE%\\models\\x.gguf", "x.gguf"],
    ["%USERPROFILE%\\", undefined],
    ["%USERPROFILE%", undefined],
    ["/Users/testuser/", undefined],
    ["/Users/testuser", undefined],
    ["/home/user/", undefined],
    ["C:\\Users\\user", undefined],
    ["C:\\Users\\user\\", undefined],
    ["\\\\server\\share\\user\\x.gguf", "x.gguf"],
    ["/tmp/x.gguf", "x.gguf"],
    ["hf.co/bartowski/Llama-3.2-1B-Instruct-GGUF:Q4_K_M", "Llama-3.2-1B-Instruct-GGUF:Q4_K_M"],
    ["meta-llama/Llama-3.2-1B-Instruct", "meta-llama/Llama-3.2-1B-Instruct"],
    ["library/my-models/mlx-community--Qwen3.8-27B-4bit", "library/my-models/mlx-community--Qwen3.8-27B-4bit"],
    ["library/my-models/oQ/Ornith-1.5-35B-A3B-oQ6e-fixed-mtp", "library/my-models/oQ/Ornith-1.5-35B-A3B-oQ6e-fixed-mtp"],
    ["/library/my-models/mlx-community--Qwen3.8-27B-4bit", "mlx-community--Qwen3.8-27B-4bit"],
    ["library/../Users/alice/secret.gguf", "secret.gguf"],
    ["library/users/alice/secret.gguf", "secret.gguf"],
    ["llama3.2:1b", "llama3.2:1b"],
  ];
  for (const [input, expected] of cases) {
    assert.equal(normalizeServedModelId(input), expected, JSON.stringify(input));
  }
  for (const input of cases.map(([value]) => value)) {
    const stored = normalizeServedModelId(input);
    assert.ok(stored === undefined || !/user|alice|Users|HOME|USERPROFILE|[\\]/u.test(stored), `${JSON.stringify(input)} kept ${stored}`);
  }
});

test("format (bidi, zero-width) and control characters are removed, and the 200-character cap holds", () => {
  assert.equal(normalizeServedModelId("\u202Eemma.gguf"), "emma.gguf", "right-to-left override");
  assert.equal(normalizeServedModelId("gem\u200Bma\u2066-3\u2069\uFEFF"), "gemma-3", "zero-width, isolates, BOM");
  assert.equal(normalizeServedModelId("qwen\u0085\u009b3"), "qwen3", "C1 controls");
  assert.equal(normalizeServedModelId("qwen\u2028\u20293"), "qwen3", "line and paragraph separators");
  assert.equal(normalizeServedModelId("\u202E"), undefined);
  assert.equal(normalizeServedModelId("x".repeat(200)), "x".repeat(200));
  assert.equal(normalizeServedModelId(`/models/${"x".repeat(201)}.gguf`), undefined);
  assert.equal(normalizeServedModelId(`/${"d/".repeat(300)}x.gguf`), "x.gguf", "a deep path keeps only its file");
});
