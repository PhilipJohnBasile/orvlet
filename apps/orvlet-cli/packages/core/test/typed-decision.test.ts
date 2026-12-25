// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/typed-decision.test.ts
// Typed decisions through any configured provider (specs/typed-decisions.md): the pure half and the
// runtime refusals that happen before any model request.
import assert from "node:assert/strict";
import test from "node:test";
import {
  buildDecisionMessages,
  canonicalJson,
  decisionResponseSchema,
  expandDecisionOptions,
  formatDecisionResult,
  parseDecideCommand,
  parseDecisionReply,
  validateDecisionRequest,
  decisionConfidence,
  decisionExperimentalPaths,
  DECISION_EXPERIMENTAL_CONTEXT_CHARS,
} from "../src/decision/decision.ts";
import { decide } from "../src/runtime/methods/decision.ts";

test("option sets expand to their values and refuse bad shapes", () => {
  assert.deepEqual(expandDecisionOptions({ type: "boolean" }), [true, false]);
  assert.deepEqual(expandDecisionOptions({ type: "integer", minimum: 1, maximum: 4 }), [1, 2, 3, 4]);
  assert.deepEqual(expandDecisionOptions({ type: "number", minimum: 0, maximum: 1, step: 0.25 }), [0, 0.25, 0.5, 0.75, 1]);
  assert.deepEqual(expandDecisionOptions({ type: "enum", values: ["a", { b: 1 }, null] }), ["a", { b: 1 }, null]);
  assert.throws(() => expandDecisionOptions({ type: "enum", values: ["only"] }), /2 to 64 options/u);
  assert.throws(() => expandDecisionOptions({ type: "enum", values: [{ a: 1, b: 2 }, { b: 2, a: 1 }] }), /listed twice/u);
  assert.throws(() => expandDecisionOptions({ type: "integer", minimum: 0, maximum: 100 }), /got 101/u);
  assert.throws(() => expandDecisionOptions({ type: "number", minimum: 0, maximum: 1, step: 0 }), /step must be above 0/u);
  assert.throws(() => expandDecisionOptions({ type: "schema", schema: {} }), /enum, boolean, integer or number/u);
  assert.throws(() => expandDecisionOptions({ type: "boolean", extra: 1 }), /no other field/u);
  assert.throws(() => expandDecisionOptions({ type: "enum", values: ["x".repeat(2000), "y"] }), /at most 1024 bytes/u);
});

test("requests are validated before any model call", () => {
  assert.throws(() => validateDecisionRequest({ question: " ", options: { type: "boolean" } }), /question is empty/u);
  assert.throws(
    () =>
      validateDecisionRequest({
        question: "Which?",
        options: { type: "boolean" },
        images: [{ mediaType: "image/tiff", dataUrl: "data:image/tiff;base64,AA==" }],
      }),
    /PNG, JPEG, GIF or WebP/u,
  );
  assert.throws(
    () =>
      validateDecisionRequest({
        question: "Which?",
        options: { type: "boolean" },
        images: Array.from({ length: 5 }, () => ({ mediaType: "image/png", dataUrl: "data:image/png;base64,AA==" })),
      }),
    /at most 4 images/u,
  );
});

test("the request names every option in canonical JSON and carries images as image blocks", () => {
  const values = ["bug", "feature", { kind: "other", why: 1 }];
  const messages = buildDecisionMessages(
    {
      question: "What is this issue?",
      options: { type: "enum", values },
      context: "Title: crash on start",
      images: [{ mediaType: "image/png", dataUrl: "data:image/png;base64,iVBORw0KGgo=" }],
    },
    values,
  );
  assert.equal(messages[0]!.role, "system");
  assert.match(String(messages[0]!.content), /exactly one JSON object/u);
  const user = messages[1]!.content as { type: string; text?: string; dataUrl?: string }[];
  assert.equal(user[0]!.type, "text");
  assert.match(user[0]!.text!, /Context:\nTitle: crash on start/u);
  assert.match(user[0]!.text!, /1\. "bug"\n2\. "feature"\n3\. \{"kind":"other","why":1\}/u);
  assert.equal(user[1]!.type, "image");
  assert.deepEqual(decisionResponseSchema(values), {
    type: "object",
    properties: { answer: { enum: values } },
    required: ["answer"],
    additionalProperties: false,
  });
});

test("replies are parsed exactly: fences and think blocks go, anything else fails", () => {
  const values = ["bug", "feature", 3, { a: 1, b: [2] }];
  assert.deepEqual(parseDecisionReply('{"answer": "feature"}', values), { ok: true, index: 1 });
  assert.deepEqual(parseDecisionReply('<think>hmm</think>\n```json\n{"answer":3}\n```', values), { ok: true, index: 2 });
  assert.deepEqual(parseDecisionReply('{"answer": {"b": [2], "a": 1}}', values), { ok: true, index: 3 });
  const wrongSpelling = parseDecisionReply('{"answer": "Feature"}', values);
  assert.equal(wrongSpelling.ok, false);
  assert.match((wrongSpelling as { message: string }).message, /not one of the options/u);
  assert.equal(parseDecisionReply('{"answer": "bug", "why": "x"}', values).ok, false);
  assert.equal(parseDecisionReply("bug", values).ok, false);
  assert.equal(parseDecisionReply('The answer is {"answer": "bug"}', values).ok, false);
  assert.equal(parseDecisionReply('{"answer": "3"}', values).ok, false, "a string is not the number 3");
});

test("/decide parses questions, options and yes/no", () => {
  assert.equal(parseDecideCommand("/pwd"), null);
  assert.equal(parseDecideCommand("/decidex a -- b | c"), null);
  assert.deepEqual(parseDecideCommand("/decide Ship it? -- yes/no"), { question: "Ship it?", options: { type: "boolean" } });
  assert.deepEqual(parseDecideCommand("/decide Which label? -- bug | feature |  docs "), {
    question: "Which label?",
    options: { type: "enum", values: ["bug", "feature", "docs"] },
  });
  assert.match((parseDecideCommand("/decide Which?") as { error: string }).error, /Usage: \/decide/u);
  assert.match((parseDecideCommand("/decide Which? -- a || b") as { error: string }).error, /Every option needs text/u);
  assert.equal(canonicalJson({ b: 1, a: [true, null] }), '{"a":[true,null],"b":1}');
  assert.equal(
    formatDecisionResult({ status: "decided", choice: "bug", index: 0, model: { providerId: "p", modelId: "m" }, constrained: true }),
    "Decision: bug (p/m)",
  );
  assert.equal(
    formatDecisionResult({ status: "decided", choice: true, index: 0, model: { providerId: "p", modelId: "m" }, constrained: true }, "Ship it?"),
    'Decision on "Ship it?": true (p/m)',
  );
});

function fakeRuntime(properties: { supportsImage: boolean }) {
  const requests: unknown[] = [];
  const model = {
    providerId: "local",
    modelId: "text-only",
    displayName: "text-only",
    properties: { supportsJsonSchemaOutput: false, inputFormat: { supportsImage: properties.supportsImage } },
    generateText: async (request: unknown) => {
      requests.push(request);
      throw new Error("no request expected");
    },
    streamText: () => {
      throw new Error("no request expected");
    },
  };
  const runtime = {
    config: {},
    sessionId: "sess_1",
    getSessionModelSelection: () => ({ providerId: "local", modelId: "text-only" }),
    modelFactory: () => model,
  };
  return { runtime, requests };
}

test("a decision with images for a model without image input fails before any request", async () => {
  const { runtime, requests } = fakeRuntime({ supportsImage: false });
  const result = await decide.call(runtime as never, {
    question: "What does the screenshot show?",
    options: { type: "enum", values: ["error dialog", "login form"] },
    images: [{ mediaType: "image/png", dataUrl: "data:image/png;base64,iVBORw0KGgo=" }],
  });
  assert.equal(result.status, "failed");
  assert.equal((result as { code: string }).code, "images_not_supported");
  assert.match((result as { message: string }).message, /local\/text-only does not accept images/u);
  assert.equal(requests.length, 0);
});

test("an invalid option set or a task without a model fails before any request", async () => {
  const { runtime, requests } = fakeRuntime({ supportsImage: true });
  const invalid = await decide.call(runtime as never, { question: "Pick", options: { type: "enum", values: [1] } });
  assert.deepEqual(invalid, { status: "failed", code: "invalid_request", message: "A decision needs 2 to 64 options (got 1)." });
  const noModel = await decide.call({ ...runtime, getSessionModelSelection: () => undefined } as never, {
    question: "Pick",
    options: { type: "boolean" },
  });
  assert.equal((noModel as { code: string }).code, "no_model");
  assert.equal(requests.length, 0);
});

test("row 2608: image input and long context are marked experimental, and confidence is stated or its absence is", async () => {
  const decided = { status: "decided" as const, choice: "bug", index: 0, model: { providerId: "p", modelId: "m" }, constrained: true };
  assert.deepEqual(decisionExperimentalPaths({}), []);
  assert.deepEqual(decisionExperimentalPaths({ imageCount: 2, contextChars: DECISION_EXPERIMENTAL_CONTEXT_CHARS }), ["image input"]);
  assert.deepEqual(decisionExperimentalPaths({ contextChars: DECISION_EXPERIMENTAL_CONTEXT_CHARS + 1 }), ["long context"]);
  assert.equal(formatDecisionResult(decided, undefined, { imageCount: 0 }), 'Decision: bug (p/m)', "an ordinary decision reads as before");
  assert.equal(
    formatDecisionResult(decided, "What is this?", { imageCount: 1 }),
    'Decision on "What is this?": bug (p/m) [experimental: image input; no confidence reported by this provider]',
  );
  assert.equal(
    formatDecisionResult({ ...decided, confidence: 0.931 }, undefined, { imageCount: 1, contextChars: 40_000 }),
    "Decision: bug (p/m) [experimental: image input and long context; confidence 93.1%]",
  );
});

test("row 2608: a provider's reported token confidence becomes DecisionResult.confidence, and absence stays absent", () => {
  const metadata = { orvletTokenConfidence: { tokens: 12, meanLogprob: -0.07, confidence: 0.931, lowTokens: 0 } };
  assert.equal(decisionConfidence(metadata), 0.931);
  assert.equal(decisionConfidence({ orvletTokenConfidence: { tokens: 12 } }), undefined, "malformed evidence is not invented");
  assert.equal(decisionConfidence(undefined), undefined);
  assert.equal(decisionConfidence({}), undefined);
});


test("a decision context block preserves long context separately from question and options", () => {
  const context = "sentinel " + "x".repeat(33_000) + " -- this | remains context";
  assert.deepEqual(parseDecideCommand(`/decide Which label? -- bug | feature\n\nContext:\n${context}`), {
    question: "Which label?", options: { type: "enum", values: ["bug", "feature"] }, context,
  });
  assert.deepEqual(parseDecideCommand("/decide Ship? -- yes/no\r\n\r\nContext:\r\nOnly verified input."), {
    question: "Ship?", options: { type: "boolean" }, context: "Only verified input.",
  });
});
