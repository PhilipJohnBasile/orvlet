// Production success path of the runtime's local-vision grounding port (parity row 1413,
// specs/computer-use-local-grounding-v153-row-1413.md): createComputerUseGroundingModelPort.generate
// goes through the real generateWorkspaceText, and the screenshot never becomes a session event.
import assert from "node:assert/strict";
import test from "node:test";
import { ModelRetryBudget, type ModelInputMessage, type ModelRequest } from "@orvlet/contracts";
import { fixture } from "./fixtures/turn-brief-runtime.ts";
import { getCurrentModelInvocationContext } from "../src/runtime/deps.ts";
import { createComputerUseGroundingModelPort } from "../src/runtime/computer-use-grounding-model.ts";
import { COMPUTER_USE_GROUNDING_QUERY_SOURCE } from "../src/runtime/methods/workspace-generate-text.ts";

const SCREENSHOT_BASE64 = "U0NSRUVOU0hPVC1CWVRFUw==";
const schema = {
  type: "object",
  properties: { found: { type: "boolean" } },
  required: ["found"],
  additionalProperties: false,
};
const reply = JSON.stringify({ found: true, box: { x1: 100, y1: 200, x2: 300, y2: 400 }, confidence: 0.9 });

function groundingMessages(): ModelInputMessage[] {
  return [
    { role: "system", content: "Locate the target on the screenshot." },
    {
      role: "user",
      content: [
        { type: "text", text: "Target: Send button" },
        { type: "image", mediaType: "image/jpeg", dataUrl: `data:image/jpeg;base64,${SCREENSHOT_BASE64}` },
      ],
    },
  ] as ModelInputMessage[];
}

function setup() {
  const budgets: unknown[] = [];
  const f = fixture(async () => {
    budgets.push(getCurrentModelInvocationContext()?.modelRetryBudget);
    return { text: reply, finishReason: "stop", usage: { inputTokens: 900, outputTokens: 30, totalTokens: 930 } };
  });
  // The task model ("different/other") is not a local vision model; only "chosen/m" qualifies.
  f.runtime.modelCatalogPort = { listModels: () => [
    { providerId: "different", modelId: "other", reasoningLevels: ["none"], current: true },
    { providerId: "chosen", modelId: "m", reasoningLevels: ["none"], current: false, localVision: true },
  ] } as never;
  return { ...f, budgets };
}

test("generate sends one detached computer_use_grounding request with the schema, temperature 0 and no tools", async () => {
  const f = setup();
  const port = createComputerUseGroundingModelPort(f.runtime);
  const model = port.select();
  assert.deepEqual(model, { providerId: "chosen", modelId: "m" });
  const result = await port.generate({
    model: model!,
    messages: groundingMessages(),
    responseJsonSchema: schema,
    maxOutputTokens: 160,
    temperature: 0,
    abortSignal: new AbortController().signal,
  });
  assert.deepEqual(result, { text: reply, finishReason: "stop" });

  assert.equal(f.requests.length, 1, "exactly one request, no retries");
  const request = f.requests[0] as ModelRequest & { responseJsonSchema?: unknown; temperature?: number };
  assert.deepEqual(request.responseJsonSchema, schema, "the grounding schema reaches the provider request");
  assert.equal(request.temperature, 0, "greedy decoding reaches the provider request");
  assert.deepEqual(request.tools, [], "no tools are offered to the grounding model");
  assert.equal(request.options?.maxOutputTokens, 160);
  assert.equal(request.messages.length, 2, "no session history is mixed in");
  assert.match(JSON.stringify(request.messages), new RegExp(SCREENSHOT_BASE64), "the screenshot goes to the local vision model");
  assert.deepEqual(f.budgets, [ModelRetryBudget.Single], "a single attempt: no hidden retries");

  // The screenshot is not appended to the session's event log: no model_request/model_complete events.
  assert.deepEqual(f.events.map((event) => event.type), [], "nothing is appended to the session event log");
  assert.doesNotMatch(JSON.stringify(f.events), new RegExp(SCREENSHOT_BASE64));

  // Usage is still accounted, under the grounding query source, without the image bytes.
  assert.ok(f.usage.length >= 1, "the auxiliary request records usage");
  const facts = f.usage as Array<{ querySource?: string; status?: string; providerId?: string; modelId?: string }>;
  assert.ok(facts.every((fact) => fact.querySource === COMPUTER_USE_GROUNDING_QUERY_SOURCE));
  assert.equal(facts.at(-1)?.status, "completed");
  assert.doesNotMatch(JSON.stringify(f.usage), new RegExp(SCREENSHOT_BASE64), "usage facts carry no screenshot bytes");
});

test("generate without a temperature leaves the model's sampling unchanged", async () => {
  const f = setup();
  const port = createComputerUseGroundingModelPort(f.runtime);
  await port.generate({
    model: { providerId: "chosen", modelId: "m" },
    messages: groundingMessages(),
    responseJsonSchema: schema,
    maxOutputTokens: 64,
    abortSignal: new AbortController().signal,
  } as never);
  assert.equal(f.requests.length, 1);
  assert.equal("temperature" in f.requests[0]!, false);
  assert.deepEqual(f.events, []);
});

test("a failed grounding request records the failure as usage and appends no session event", async () => {
  const f = fixture(async () => {
    throw new Error("engine refused the request");
  });
  f.runtime.modelCatalogPort = { listModels: () => [
    { providerId: "chosen", modelId: "m", reasoningLevels: ["none"], current: false, localVision: true },
  ] } as never;
  const port = createComputerUseGroundingModelPort(f.runtime);
  await assert.rejects(
    port.generate({
      model: { providerId: "chosen", modelId: "m" },
      messages: groundingMessages(),
      responseJsonSchema: schema,
      maxOutputTokens: 64,
      temperature: 0,
      abortSignal: new AbortController().signal,
    }),
    /engine refused/u,
  );
  assert.equal(f.requests.length, 1, "no retry after a failure");
  assert.deepEqual(f.events, []);
  const facts = f.usage as Array<{ querySource?: string; status?: string }>;
  assert.equal(facts.at(-1)?.querySource, COMPUTER_USE_GROUNDING_QUERY_SOURCE);
  assert.equal(facts.at(-1)?.status, "error");
});
