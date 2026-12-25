// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/ask-user-question-flow.test.ts
// AskUserQuestion end to end on the agent side (specs/tool-approvals.md, user input): the model's
// call runs through the real tool executor and the protocol interaction broker; the question
// reaches the client as interaction/requestUserInput, the user's answer comes back either as that
// request's response or as a v4 resolveInteraction (the desktop ElicitationDialog path), and the
// tool returns the answers to the model. Declining returns a denial and never runs the tool.
import assert from "node:assert/strict";
import test from "node:test";
import { AskUserQuestionInputSchema, type SessionId } from "@orvlet/contracts";
import { orvletProtocolMethods } from "@orvlet/shared";
import { PermissionService } from "../../core/src/permission/service.ts";
import { createToolRegistry } from "../../core/src/tool/registry.ts";
import { ToolExecutorImpl } from "../../core/src/tool/executor/impl.ts";
import { askUserQuestionToolEntry } from "../../core/src/tool/handlers/ask-user-question.ts";
import { createProtocolInteractionBroker } from "../src/orvlet-protocol/interaction-broker.ts";
import { V4InteractionRegistry } from "../src/orvlet-protocol-v4/interaction-registry.ts";

const QUESTIONS = [
  {
    question: "Which date library should we use?",
    header: "Library",
    multiSelect: false,
    options: [
      { label: "date-fns (Recommended)", description: "Small, tree-shakeable functions." },
      { label: "Luxon", description: "Immutable DateTime objects." },
    ],
  },
  {
    question: "Which formats must be supported?",
    header: "Formats",
    multiSelect: true,
    options: [
      { label: "ISO 8601", description: "2026-09-29" },
      { label: "RFC 2822", description: "Tue, 29 Sep 2026" },
      { label: "Unix time", description: "Seconds since 1970" },
    ],
  },
];

type ClientRequest = { method: string; params: Record<string, unknown>; signal?: AbortSignal };

function harness(answerClient: (request: ClientRequest) => Promise<unknown>, replacement?: unknown) {
  const registry = new V4InteractionRegistry();
  const clientRequests: ClientRequest[] = [];
  const events: string[] = [];
  const context = {
    v4Interactions: registry,
    sessions: new Map(),
    deps: {},
    requestClient: (method: string, params: Record<string, unknown>, schema: { parse(value: unknown): unknown }, options?: { signal?: AbortSignal }) => {
      const request = { method, params, signal: options?.signal };
      clientRequests.push(request);
      return answerClient(request).then((value) => schema.parse(value));
    },
  };
  const tools = createToolRegistry();
  tools.register(askUserQuestionToolEntry);
  const executor = new ToolExecutorImpl({
    registry: tools,
    permissionService: new PermissionService(),
    permissionBroker: createProtocolInteractionBroker(context as never),
    ...(replacement === undefined ? {} : {
      hookRunner: {
        run: async ({ hookEventName }) => ({
          additionalContexts: [],
          ...(hookEventName === "PreToolUse" ? { updatedInput: replacement } : {}),
        }),
      },
    }),
    emitEvent: async (event) => { events.push(event.type); },
    sessionId: "sess_ask" as SessionId,
    sessionStore: {
      getSession: async () => ({ projectID: "project" }),
      getProjectPermission: async () => null,
      saveProjectPermission: async () => null,
    } as never,
    workingDirectory: "/workspace",
    workspaceRoot: "/workspace",
    // Full access still asks: the question is the user's to answer.
    mode: "yolo",
  });
  return { registry, clientRequests, executor, events };
}

function neverAnswered(request: ClientRequest): Promise<unknown> {
  // A v4 client answers through resolveInteraction; this request is cancelled when it does.
  return new Promise((_resolve, reject) => {
    request.signal?.addEventListener("abort", () => reject(new Error("cancelled")), { once: true });
  });
}

test("the question reaches the client and the user's answers are returned to the model", async () => {
  const { clientRequests, executor } = harness(async () => ({
    action: "accept",
    content: {
      answers: {
        "Which date library should we use?": "date-fns (Recommended)",
        "Which formats must be supported?": "ISO 8601, Unix time",
      },
    },
  }));
  const result = await executor.execute({ id: "call_ask_1", name: "AskUserQuestion", input: { questions: QUESTIONS } });
  assert.equal(result.success, true, JSON.stringify(result));
  assert.deepEqual((result.output as { answers: Record<string, string> }).answers, {
    "Which date library should we use?": "date-fns (Recommended)",
    "Which formats must be supported?": "ISO 8601, Unix time",
  });
  assert.equal(clientRequests.length, 1);
  assert.equal(clientRequests[0]!.method, orvletProtocolMethods.interactionRequestUserInput);
  const sent = clientRequests[0]!.params as { questions: Array<{ question: string; multiSelect?: boolean; options: Array<{ label: string }> }> };
  assert.deepEqual(sent.questions.map((question) => question.question), QUESTIONS.map((question) => question.question));
  assert.equal(sent.questions[1]!.multiSelect, true);
  assert.deepEqual(sent.questions[0]!.options.map((option) => option.label), ["date-fns (Recommended)", "Luxon"]);
});

test("a v4 resolveInteraction answer (the desktop dialog) settles the pending question", async () => {
  const { registry, clientRequests, executor } = harness(neverAnswered);
  const running = executor.execute({ id: "call_ask_2", name: "AskUserQuestion", input: { questions: [QUESTIONS[0]] } });
  // Wait for the question to be registered, then answer it with the "Other" free text.
  for (let attempt = 0; attempt < 100 && clientRequests.length === 0; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  const requestId = String(clientRequests[0]!.params.requestId);
  assert.equal(registry.has(requestId), true);
  assert.equal(
    registry.resolve(requestId, {
      action: "accept",
      content: { answers: { "Which date library should we use?": "Temporal polyfill" } },
    }),
    true,
  );
  const result = await running;
  assert.equal(result.success, true, JSON.stringify(result));
  assert.deepEqual((result.output as { answers: Record<string, string> }).answers, {
    "Which date library should we use?": "Temporal polyfill",
  });
  assert.equal(registry.has(requestId), false);
});

test("declining the question fails the call with a denial the model can read", async () => {
  const { executor } = harness(async () => ({ action: "decline" }));
  const result = await executor.execute({ id: "call_ask_3", name: "AskUserQuestion", input: { questions: [QUESTIONS[0]] } });
  assert.equal(result.success, false);
  assert.match(JSON.stringify(result), /AskUserQuestion was declined/u);
});

test("a call that already carries answers is still asked; the model cannot answer for the user", async () => {
  const { clientRequests, executor } = harness(async () => ({
    action: "accept",
    content: { answers: { "Which date library should we use?": "Luxon" } },
  }));
  const result = await executor.execute({
    id: "call_ask_4",
    name: "AskUserQuestion",
    input: { questions: [QUESTIONS[0]], answers: { "Which date library should we use?": "date-fns (Recommended)" } },
  });
  assert.equal(result.success, true, JSON.stringify(result));
  assert.equal(clientRequests.length, 1, "the user was asked");
  assert.deepEqual((result.output as { answers: Record<string, string> }).answers, {
    "Which date library should we use?": "Luxon",
  });
});

for (const content of [
  { answers: { [QUESTIONS[0]!.question]: "Actually my roommate and I both water the plants." },
    answer_0: "Actually my roommate and I both water the plants.", answer: "Actually my roommate and I both water the plants." },
  { answers: {} },
]) {
  test(`native correction response reaches model formatter; empty=${Object.keys(content.answers).length === 0}`, async () => {
    const { registry, clientRequests, executor } = harness(neverAnswered);
    const running = executor.execute({ id: "call_correction", name: "AskUserQuestion", input: { questions: [QUESTIONS[0]] } });
    for (let i = 0; i < 100 && clientRequests.length === 0; i++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(clientRequests.length, 1);
    const requestId = String(clientRequests[0]!.params.requestId);
    assert.equal(registry.resolve(requestId, { action: "accept", content }), true);
    assert.equal(registry.resolve(requestId, { action: "accept", content: { answers: {} } }), false, "late empty answer cannot replace user text");
    const result = await running;
    assert.equal(result.success, true, JSON.stringify(result));
    assert.deepEqual((result.output as { answers: unknown }).answers, content.answers);
    const modelText = askUserQuestionToolEntry.formatModelContent!(result.output);
    assert.equal(typeof modelText, "string");
    if (Object.keys(content.answers).length > 0) {
      assert.match(modelText as string, /Actually my roommate and I both water the plants\./u);
    } else {
      assert.doesNotMatch(modelText as string, /roommate/u);
    }
  });
}

const TEXT_QUESTION = { ...QUESTIONS[0]!, options: [], multiSelect: false, freeText: true };

test("optionless input is explicit and cannot mix text with other questions, choices or A2UI", async () => {
  assert.equal(AskUserQuestionInputSchema.safeParse({ questions: [TEXT_QUESTION] }).success, true);
  const invalid = [
    { questions: [{ ...TEXT_QUESTION, freeText: undefined }] },
    { questions: [{ ...TEXT_QUESTION, freeText: false }] },
    { questions: [{ ...TEXT_QUESTION, freeText: false, options: QUESTIONS[0]!.options.slice(0, 1) }] },
    { questions: [{ ...TEXT_QUESTION, multiSelect: true }] },
    { questions: [{ ...TEXT_QUESTION, question: "  " }] },
    { questions: [{ ...TEXT_QUESTION, header: "" }] },
    { questions: [{ ...QUESTIONS[0]!, freeText: true }] },
    { questions: [TEXT_QUESTION, QUESTIONS[0]!] },
    { questions: [QUESTIONS[0]!, TEXT_QUESTION] },
    { questions: [TEXT_QUESTION], a2ui: "[]" },
  ];
  const { clientRequests, events, executor } = harness(async () => ({ action: "decline" }));
  for (const [index, input] of invalid.entries()) {
    assert.equal(AskUserQuestionInputSchema.safeParse(input).success, false);
    const result = await executor.execute({ id: "invalid_text_" + index, name: "AskUserQuestion", input });
    assert.equal(result.success, false);
  }
  assert.equal(clientRequests.length, 0);
  assert.equal(events.includes("permission_requested"), false);
  await executor.execute({ id: "valid_text", name: "AskUserQuestion", input: { questions: [TEXT_QUESTION] } });
  assert.equal(clientRequests.length, 1);
  assert.ok(events.includes("permission_requested"));
});

test("a hook cannot replace a valid question with invalid choices before approval", async () => {
  const original = QUESTIONS[0]!;
  const invalid = { questions: [{ ...original, options: [original.options[0], original.options[0]] }] };
  const { clientRequests, events, executor } = harness(async () => ({ action: "decline" }), invalid);
  const result = await executor.execute({ id: "replaced", name: "AskUserQuestion", input: { questions: [original] } });
  assert.equal(result.success, false);
  assert.match(result.error?.message ?? "", /labels must be unique/iu);
  assert.equal(clientRequests.length, 0);
  assert.equal(events.includes("permission_requested"), false);
});

for (const structured of [true, false]) {
  test("an answered phone question preserves staged refs and notes in the tool result (" +
    (structured ? "structured" : "free text") + ")", async () => {
    const { registry, clientRequests, executor } = harness(neverAnswered);
    const question = QUESTIONS[0]!.question;
    const running = executor.execute({
      id: "phone-ask", name: "AskUserQuestion", input: { questions: structured ? QUESTIONS : [TEXT_QUESTION] },
    });
    for (let attempt = 0; attempt < 100 && !clientRequests.length; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(clientRequests.length, 1);
    assert.equal(clientRequests[0]!.method, orvletProtocolMethods.interactionRequestUserInput);
    const params = clientRequests[0]!.params;
    if (structured) {
      assert.equal((params.questions as unknown[]).length, 2);
    } else {
      assert.equal(params.prompt, TEXT_QUESTION.question);
      assert.equal(Object.hasOwn(params, "questions"), false);
    }
    const file = { ref: "/tmp/staged/test/data.part", fileName: 'my "draft".txt', mime: "text/plain", bytes: 123 };
    const attachments = [file, { ...file, ref: "https://example.test/wrong" }, { ...file, fileName: "line\nbreak" },
      { ...file, ref: "relative" }, { ...file, bytes: -1 }, { ...file, contents: "never inline file bytes" }];
    assert.equal(registry.resolve(String(clientRequests[0]!.params.requestId), structured
      ? { action: "accept", content: {
            answers: { [question]: "Luxon", [QUESTIONS[1]!.question]: ["ISO 8601", "Unix time"] },
            annotations: { [question]: { notes: "Existing note", preview: "Choice" } },
            note: "  Also test this  ", attachments,
          } }
      : { freeText: "Luxon", content: { attachments, answers: { [question]: "unexpected" } } }), true);
    const result = await running;
    assert.equal(result.success, true);
    const { answers, annotations } = result.output as { answers: Record<string, string>; annotations?: unknown };
    assert.equal(answers[question], "Luxon");
    if (structured) assert.equal(answers[QUESTIONS[1]!.question], "ISO 8601, Unix time");
    assert.deepEqual(annotations, { [question]: {
      ...(structured ? { preview: "Choice" } : {}),
      notes: (structured ? "Existing note\nAlso test this\n" : "") +
        "Attached file: " + JSON.stringify({ fileName: file.fileName, ref: file.ref, bytes: file.bytes }),
    } });
  });
}
