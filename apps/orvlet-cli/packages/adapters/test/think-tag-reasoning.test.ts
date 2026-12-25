// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/*.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { streamText, wrapLanguageModel, type LanguageModelMiddleware } from "ai";
import { thinkTagReasoningMiddleware } from "../src/model/think-tag-reasoning.ts";

type WrapStream = NonNullable<LanguageModelMiddleware["wrapStream"]>;
type DoStreamResult = Awaited<ReturnType<Parameters<WrapStream>[0]["doStream"]>>;
type StreamPart = DoStreamResult["stream"] extends ReadableStream<infer Part> ? Part : never;

function textParts(deltas: readonly string[], extra: StreamPart[] = []): StreamPart[] {
  return [
    { type: "stream-start", warnings: [] },
    ...extra,
    { type: "text-start", id: "t0" },
    ...deltas.map((delta) => ({ type: "text-delta", id: "t0", delta }) as StreamPart),
    { type: "text-end", id: "t0" },
    {
      type: "finish",
      finishReason: { unified: "stop", raw: "stop" },
      usage: {
        inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
        outputTokens: { total: 1, text: 1, reasoning: 0 },
      },
    } as StreamPart,
  ];
}

async function run(parts: StreamPart[], lookahead?: number): Promise<StreamPart[]> {
  const middleware = thinkTagReasoningMiddleware(
    lookahead === undefined ? {} : { closeOnlyLookaheadChars: lookahead },
  );
  const result = await middleware.wrapStream!({
    doStream: async () => ({
      stream: new ReadableStream<StreamPart>({
        start(controller) {
          for (const part of parts) controller.enqueue(part);
          controller.close();
        },
      }),
    }),
  } as unknown as Parameters<WrapStream>[0]);
  const out: StreamPart[] = [];
  const reader = result.stream.getReader();
  for (;;) {
    const next = await reader.read();
    if (next.done) return out;
    out.push(next.value);
  }
}

function collect(parts: StreamPart[]): { text: string; reasoning: string[]; types: string[] } {
  const reasoning = new Map<string, string>();
  let text = "";
  for (const part of parts) {
    if (part.type === "text-delta") text += part.delta;
    if (part.type === "reasoning-start") reasoning.set(part.id, "");
    if (part.type === "reasoning-delta") reasoning.set(part.id, (reasoning.get(part.id) ?? "") + part.delta);
  }
  return { text, reasoning: [...reasoning.values()], types: parts.map((part) => part.type) };
}

function assertBalanced(parts: StreamPart[]): void {
  const open = new Set<string>();
  for (const part of parts) {
    if (part.type === "reasoning-start") open.add(part.id);
    if (part.type === "reasoning-delta") assert.ok(open.has(part.id), "delta after start");
    if (part.type === "reasoning-end") assert.ok(open.delete(part.id), "end after start");
  }
  assert.equal(open.size, 0, "every reasoning block is closed");
}

test("a normal <think> block becomes reasoning and the answer stays text", async () => {
  const out = await run(textParts(["<think>plan the answer</think>\n\nThe answer is 4."]));
  const { text, reasoning } = collect(out);
  assert.deepEqual(reasoning, ["plan the answer"]);
  assert.equal(text, "The answer is 4.");
  assertBalanced(out);
});

test("tags split across chunks are still recognised", async () => {
  const out = await run(textParts(["<th", "ink>step ", "one</thi", "nk>", "Done", " <", "3"]));
  const { text, reasoning } = collect(out);
  assert.deepEqual(reasoning, ["step one"]);
  assert.equal(text, "Done <3");
  assertBalanced(out);
});

test("close-only output: text before a bare </think> is reasoning", async () => {
  const out = await run(textParts(["The user wants ", "a greeting.\n</th", "ink>\n\nHello!"]));
  const { text, reasoning } = collect(out);
  assert.deepEqual(reasoning, ["The user wants a greeting.\n"]);
  assert.equal(text, "Hello!");
  assertBalanced(out);
  // Reasoning is emitted before any answer text.
  const types = out.map((part) => part.type);
  assert.ok(types.indexOf("reasoning-start") < types.indexOf("text-delta"));
});

test("text without tags passes through unchanged", async () => {
  const deltas = ["Plain ", "answer with a < sign ", "and <b>markup</b>", " ending in <"];
  const input = textParts(deltas);
  const out = await run(input);
  const { text, reasoning } = collect(out);
  assert.deepEqual(reasoning, []);
  assert.equal(text, deltas.join(""));
  assert.deepEqual(
    out.filter((part) => part.type !== "text-delta").map((part) => part.type),
    input.filter((part) => part.type !== "text-delta").map((part) => part.type),
  );
});

test("an answer longer than the lookahead is released without waiting for the end", async () => {
  const out = await run(textParts(["x".repeat(20), "y".repeat(5)]), 16);
  const deltas = out.filter((part) => part.type === "text-delta");
  assert.equal(deltas.length, 2, "the second chunk streams on its own once the lookahead is passed");
  assert.equal(collect(out).text, "x".repeat(20) + "y".repeat(5));
});

test("provider reasoning disables close-only detection", async () => {
  const extra: StreamPart[] = [
    { type: "reasoning-start", id: "r0" },
    { type: "reasoning-delta", id: "r0", delta: "native" },
    { type: "reasoning-end", id: "r0" },
  ];
  const out = await run(textParts(["literal </think> in an answer"], extra));
  const { text, reasoning } = collect(out);
  assert.deepEqual(reasoning, ["native"]);
  assert.equal(text, "literal </think> in an answer");
});

test("streamText reports think-tag reasoning separately from the answer text", async () => {
  const model = wrapLanguageModel({
    model: {
      specificationVersion: "v3",
      provider: "fixture",
      modelId: "fixture",
      supportedUrls: {},
      doGenerate: async () => {
        throw new Error("not used");
      },
      doStream: async () => ({
        stream: new ReadableStream<StreamPart>({
          start(controller) {
            for (const part of textParts(["<think>hidden</think>", "Visible"])) controller.enqueue(part);
            controller.close();
          },
        }),
      }),
    },
    middleware: thinkTagReasoningMiddleware(),
  });
  const result = streamText({ model, prompt: "hi" });
  assert.equal(await result.text, "Visible");
  assert.equal(await result.reasoningText, "hidden");
  const response = await result.response;
  const assistant = response.messages.find((message) => message.role === "assistant");
  assert.ok(assistant && Array.isArray(assistant.content));
  const textContent = assistant.content
    .filter((part) => part.type === "text")
    .map((part) => ("text" in part ? part.text : ""))
    .join("");
  assert.equal(textContent, "Visible", "reasoning is not replayed as assistant text");
});

test("non-streaming generation splits the same way", async () => {
  const middleware = thinkTagReasoningMiddleware();
  const result = await middleware.wrapGenerate!({
    doGenerate: async () => ({
      content: [{ type: "text", text: "draft reasoning</think>Final." }],
      finishReason: { unified: "stop", raw: "stop" },
      usage: {
        inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
        outputTokens: { total: 1, text: 1, reasoning: 0 },
      },
      warnings: [],
    }),
  } as unknown as Parameters<NonNullable<LanguageModelMiddleware["wrapGenerate"]>>[0]);
  assert.deepEqual(result.content, [
    { type: "reasoning", text: "draft reasoning" },
    { type: "text", text: "Final." },
  ]);
});

/** A paced stream: each step is enqueued after its pause; returns the parts with arrival times. */
async function runPaced(
  steps: Array<{ afterMs: number; parts: StreamPart[] }>,
  options: { closeOnlyIdleReleaseMs?: number; closeOnlyHoldMs?: number },
): Promise<{ parts: StreamPart[]; at: number[]; enqueuedAt: number[] }> {
  const middleware = thinkTagReasoningMiddleware(options);
  const enqueuedAt: number[] = [];
  const started = Date.now();
  const result = await middleware.wrapStream!({
    doStream: async () => ({
      stream: new ReadableStream<StreamPart>({
        async start(controller) {
          for (const step of steps) {
            await new Promise((done) => setTimeout(done, step.afterMs));
            enqueuedAt.push(Date.now() - started);
            for (const part of step.parts) controller.enqueue(part);
          }
          controller.close();
        },
      }),
    }),
  } as unknown as Parameters<WrapStream>[0]);
  const parts: StreamPart[] = [];
  const at: number[] = [];
  const reader = result.stream.getReader();
  for (;;) {
    const next = await reader.read();
    if (next.done) return { parts, at, enqueuedAt };
    parts.push(next.value);
    at.push(Date.now() - started);
  }
}

/** The parts of `textParts(deltas)` split after its first text delta. */
function splitAfterFirstDelta(deltas: readonly string[]): [StreamPart[], StreamPart[]] {
  const parts = textParts(deltas);
  const index = parts.findIndex((part) => part.type === "text-delta");
  return [parts.slice(0, index + 1), parts.slice(index + 1)];
}

// Regression (row 333 / row 1620 messaging channels): a short answer from a loopback model that
// paused after its first chunk was held whole until the text part ended, so no partial answer
// reached the task view or a chat, and chats got one final message instead of an edited one.
test("a short answer followed by a pause is released before the pause ends", async () => {
  const [first, rest] = splitAfterFirstDelta(["Hello from Orvlet. ", "The rest arrived later."]);
  const { parts, at, enqueuedAt } = await runPaced(
    [
      { afterMs: 0, parts: first },
      { afterMs: 600, parts: rest },
    ],
    { closeOnlyIdleReleaseMs: 100 },
  );
  const index = parts.findIndex((part) => part.type === "text-delta");
  assert.equal((parts[index] as { delta: string }).delta, "Hello from Orvlet. ");
  assert.ok(at[index]! < enqueuedAt[1]!, `first half shown at ${at[index]} ms, the rest arrived at ${enqueuedAt[1]} ms`);
  assert.equal(collect(parts).text, "Hello from Orvlet. The rest arrived later.");
  assert.deepEqual(collect(parts).reasoning, []);
});

test("close-only reasoning that keeps streaming is not released by the idle bound", async () => {
  const parts = textParts(["thinking ", "about it", "</think>", "Answer."]);
  const deltas = parts.filter((part) => part.type === "text-delta");
  const others = parts.filter((part) => part.type !== "text-delta");
  // stream-start, text-start | deltas | text-end, finish
  const { parts: out } = await runPaced(
    [
      { afterMs: 0, parts: [others[0]!, others[1]!, deltas[0]!] },
      { afterMs: 40, parts: [deltas[1]!] },
      { afterMs: 40, parts: [deltas[2]!, deltas[3]!, ...others.slice(2)] },
    ],
    { closeOnlyIdleReleaseMs: 400 },
  );
  const { text, reasoning } = collect(out);
  assert.equal(text, "Answer.");
  assert.deepEqual(reasoning, ["thinking about it"]);
  assertBalanced(out);
});

test("the idle bound can be turned off", async () => {
  const [first, rest] = splitAfterFirstDelta(["Short.", " More."]);
  const { parts, at, enqueuedAt } = await runPaced(
    [
      { afterMs: 0, parts: first },
      { afterMs: 300, parts: rest },
    ],
    { closeOnlyIdleReleaseMs: 0, closeOnlyHoldMs: 0 },
  );
  const index = parts.findIndex((part) => part.type === "text-delta");
  assert.ok(at[index]! >= enqueuedAt[1]!, "held until the part ended");
  assert.equal(collect(parts).text, "Short. More.");
});

// Row 2413: a slow local model that streams a clause every 200 ms never pauses long enough for the
// idle bound, and a reply shorter than the 256-character lookahead therefore arrived whole only at
// text-end. The total hold bound releases the first words while the model is still generating.
test("a slow stream that never pauses is released by the total hold bound", async () => {
  const deltas = ["First clause. ", "Second clause. ", "Third clause. ", "Fourth clause. "];
  const all = textParts(deltas);
  const textDeltas = all.filter((part) => part.type === "text-delta");
  const others = all.filter((part) => part.type !== "text-delta");
  const { parts, at, enqueuedAt } = await runPaced(
    [
      { afterMs: 0, parts: [others[0]!, others[1]!, textDeltas[0]!] },
      { afterMs: 200, parts: [textDeltas[1]!] },
      { afterMs: 200, parts: [textDeltas[2]!] },
      { afterMs: 200, parts: [textDeltas[3]!, ...others.slice(2)] },
    ],
    { closeOnlyIdleReleaseMs: 0, closeOnlyHoldMs: 250 },
  );
  const index = parts.findIndex((part) => part.type === "text-delta");
  assert.equal((parts[index] as { delta: string }).delta, "First clause. Second clause. ");
  assert.ok(at[index]! < enqueuedAt.at(-1)!, `first words shown at ${at[index]} ms, the stream ended at ${enqueuedAt.at(-1)} ms`);
  assert.equal(collect(parts).text, deltas.join(""));
  assert.deepEqual(collect(parts).reasoning, []);
});

test("close-only reasoning that resolves before the hold bound stays reasoning", async () => {
  const all = textParts(["thinking ", "about it", "</think>", "Answer."]);
  const textDeltas = all.filter((part) => part.type === "text-delta");
  const others = all.filter((part) => part.type !== "text-delta");
  const { parts } = await runPaced(
    [
      { afterMs: 0, parts: [others[0]!, others[1]!, textDeltas[0]!] },
      { afterMs: 40, parts: [textDeltas[1]!] },
      { afterMs: 40, parts: [textDeltas[2]!, textDeltas[3]!, ...others.slice(2)] },
    ],
    { closeOnlyIdleReleaseMs: 0, closeOnlyHoldMs: 400 },
  );
  const { text, reasoning } = collect(parts);
  assert.equal(text, "Answer.");
  assert.deepEqual(reasoning, ["thinking about it"]);
  assertBalanced(parts);
});

test("the hold bound can be turned off", async () => {
  const deltas = ["First clause. ", "Second clause. "];
  const all = textParts(deltas);
  const textDeltas = all.filter((part) => part.type === "text-delta");
  const others = all.filter((part) => part.type !== "text-delta");
  const { parts, at, enqueuedAt } = await runPaced(
    [
      { afterMs: 0, parts: [others[0]!, others[1]!, textDeltas[0]!] },
      { afterMs: 150, parts: [textDeltas[1]!, ...others.slice(2)] },
    ],
    { closeOnlyIdleReleaseMs: 0, closeOnlyHoldMs: 0 },
  );
  const index = parts.findIndex((part) => part.type === "text-delta");
  assert.ok(at[index]! >= enqueuedAt.at(-1)!, "held until the text part ended");
  assert.equal(collect(parts).text, deltas.join(""));
});
