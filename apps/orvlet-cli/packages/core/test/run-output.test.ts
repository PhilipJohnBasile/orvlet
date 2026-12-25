// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/run-output.test.ts
// Typed Structured Turn Outputs (specs/typed-turn-outputs.md): strict JSON Schema Draft 7 / 2020-12
// validation, size caps (32 KB schema, 200 KB payload), permission invariant (allowed in plan &
// read-only modes without approval), self-correction resubmit loop, and AiRunRecord persistence.
import assert from "node:assert/strict";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import {
  InMemorySessionEventStore,
  SessionEventType,
  SUBMIT_OUTPUT_TOOL_NAME,
  type CollaborationMode,
  type MessageInfo,
  type Model,
  type ModelRequest,
  type ModelTextResult,
  type PermissionBrokerRequest,
  type SessionEntryRecord,
  type SessionEvent,
  type SessionId,
  type SessionStorePort,
} from "@orvlet/contracts";
import { AI_RUN_SESSION_ENTRY_TYPE, aiRunRecordSchema } from "@orvlet/shared/ai-participants";
import {
  RUN_OUTPUT_MAX_PAYLOAD_BYTES,
  RUN_OUTPUT_MAX_SCHEMA_BYTES,
  buildOutputInstructions,
  checkOutput,
  outputRequestProblem,
  outputSchemaProblem,
} from "../src/runtime/runOutput.ts";
import { AgentRuntime } from "../src/runtime/agent-runtime.ts";
import { PermissionService } from "../src/permission/service.ts";
import { resolveRuntimePermissionCapability } from "../src/tool/executor/permission-capability.ts";
import { submitOutputToolEntry } from "../src/tool/handlers/submit-output.ts";

// ── Unit tests: schema validation, caps, control-command guard, strict Draft 7 / 2020-12 checks ──

test("outputSchemaProblem enforces 32 KB UTF-8 cap, object shape, and valid JSON Schema keywords", () => {
  assert.equal(outputSchemaProblem({ type: "object", properties: { ok: { type: "boolean" } } }), null);
  assert.match(outputSchemaProblem(null) ?? "", /JSON object/u);
  assert.match(outputSchemaProblem(["array"]) ?? "", /JSON object/u);
  assert.match(outputSchemaProblem("string") ?? "", /JSON object/u);

  const oversized = {
    type: "object",
    description: "x".repeat(RUN_OUTPUT_MAX_SCHEMA_BYTES + 10),
  };
  assert.match(outputSchemaProblem(oversized) ?? "", /exceeds the 32,768-byte \(32 KB\) limit/u);

  // Just under 32 KB passes.
  const exactFit = {
    type: "object",
    description: "x".repeat(RUN_OUTPUT_MAX_SCHEMA_BYTES - 100),
  };
  assert.equal(outputSchemaProblem(exactFit), null);

  assert.match(outputSchemaProblem({ type: "not_a_type" }) ?? "", /unsupported type/u);
  assert.match(outputSchemaProblem({ required: [123] }) ?? "", /array of property names/u);
  assert.match(outputSchemaProblem({ pattern: "[unclosed" }) ?? "", /invalid regular expression/u);
  assert.match(outputSchemaProblem({ $ref: "#/$defs/missing" }) ?? "", /could not be resolved/u);
  assert.match(outputSchemaProblem({ oneOf: [] }) ?? "", /non-empty array/u);
  assert.match(outputSchemaProblem({ enum: [] }) ?? "", /non-empty array/u);
});

test("outputRequestProblem rejects empty messages and control commands", () => {
  const schema = { type: "object", properties: { ok: { type: "boolean" } } };
  assert.equal(outputRequestProblem(schema, "Analyze this repo"), null);
  assert.match(outputRequestProblem(schema, "   ") ?? "", /empty message/u);
  for (const command of ["/compact", "/rewind", "/reload", "/reset-cache", "/cd /tmp", "/goal ship", "/logout", "!!ls"]) {
    assert.match(outputRequestProblem(schema, command) ?? "", /control command/u, `rejected ${command}`);
  }
});

test("checkOutput enforces 200 KB payload cap and valid JSON syntax", () => {
  const schema = { type: "object", properties: { text: { type: "string" } }, required: ["text"] };
  const hugeJson = JSON.stringify({ text: "a".repeat(RUN_OUTPUT_MAX_PAYLOAD_BYTES + 100) });
  const oversized = checkOutput(schema, hugeJson);
  assert.equal(oversized.ok, false);
  assert.match(oversized.problem, /204,800-byte \(200 KB\) limit/u);

  const syntax = checkOutput(schema, "{not valid json");
  assert.equal(syntax.ok, false);
  assert.match(syntax.problem, /invalid JSON/u);
});

test("checkOutput strictly validates Draft 7 / 2020-12 keywords with nested path diagnostics", () => {
  const schema = {
    $defs: {
      tag: { type: "string", pattern: "^[a-z-]+$", minLength: 2, maxLength: 16 },
    },
    type: "object",
    required: ["summary", "status", "items"],
    additionalProperties: false,
    properties: {
      summary: { type: "string", minLength: 3 },
      status: { enum: ["pass", "fail"] },
      version: { const: 2 },
      count: { type: "integer", minimum: 1, maximum: 10 },
      tuple: { prefixItems: [{ type: "string" }, { type: "integer" }], items: false },
      items: {
        type: "array",
        minItems: 1,
        uniqueItems: true,
        items: {
          type: "object",
          required: ["name", "tag"],
          additionalProperties: false,
          properties: {
            name: { type: "string" },
            tag: { $ref: "#/$defs/tag" },
            detail: {
              oneOf: [
                { type: "object", required: ["code"], additionalProperties: false, properties: { code: { type: "integer" } } },
                { type: "object", required: ["reason"], additionalProperties: false, properties: { reason: { type: "string" } } },
              ],
            },
            note: { anyOf: [{ type: "string" }, { type: "null" }] },
          },
        },
      },
    },
  };

  // Missing required field, excess root & nested keys, wrong integer, invalid enum, bad const, bad pattern, oneOf matching 2 or 0
  const invalid = checkOutput(
    schema,
    JSON.stringify({
      status: "maybe",
      version: 3,
      count: 2.5,
      extraRoot: true,
      tuple: ["ok", 1, "too-many"],
      items: [
        { name: "first", tag: "BAD TAG!", extraNested: 1, detail: { wrong: true }, note: 42 },
      ],
    }),
  );
  assert.equal(invalid.ok, false);
  const paths = invalid.errors.map((entry) => entry.path);
  assert.ok(paths.includes("$.summary"), `expected $.summary in ${paths.join(", ")}`);
  assert.ok(paths.includes("$.extraRoot"), `expected $.extraRoot in ${paths.join(", ")}`);
  assert.ok(paths.includes("$.status"), `expected $.status in ${paths.join(", ")}`);
  assert.ok(paths.includes("$.version"), `expected $.version in ${paths.join(", ")}`);
  assert.ok(paths.includes("$.count"), `expected $.count in ${paths.join(", ")}`);
  assert.ok(paths.includes("$.tuple[2]"), `expected $.tuple[2] in ${paths.join(", ")}`);
  assert.ok(paths.includes("$.items[0].tag"), `expected $.items[0].tag in ${paths.join(", ")}`);
  assert.ok(paths.includes("$.items[0].extraNested"), `expected $.items[0].extraNested in ${paths.join(", ")}`);
  assert.ok(paths.includes("$.items[0].detail"), `expected $.items[0].detail in ${paths.join(", ")}`);
  assert.ok(paths.includes("$.items[0].note"), `expected $.items[0].note in ${paths.join(", ")}`);
  assert.match(invalid.problem, /missing required property "summary"/u);
  assert.match(invalid.problem, /unexpected property "extraRoot" is not allowed/u);
  assert.match(invalid.problem, /Fix every issue listed above and call submit_output again/u);

  const validPayload = {
    summary: "All checks passed",
    status: "pass",
    version: 2,
    count: 3,
    tuple: ["alpha", 7],
    items: [
      { name: "check-1", tag: "unit-test", detail: { code: 200 }, note: null },
    ],
  };
  const valid = checkOutput(schema, JSON.stringify(validPayload));
  assert.equal(valid.ok, true);
  assert.deepEqual(valid.value, validPayload);
});

test("buildOutputInstructions references submit_output and embeds serialized schema", () => {
  const schema = { type: "object", required: ["answer"], properties: { answer: { type: "string" } } };
  const text = buildOutputInstructions(schema);
  assert.match(text, /submit_output/u);
  assert.match(text, /"answer"/u);
  assert.match(text, /call `submit_output` again/u);
});

// ── Permission invariant: allowed in plan mode, read-only profile, and build/ask mode without approval ──

test("submit_output is permitted without approval in plan mode, read-only profiles, and ask mode", () => {
  const permission = new PermissionService();
  const capability = resolveRuntimePermissionCapability(submitOutputToolEntry);
  assert.equal(capability.readOnly, true);
  assert.equal(capability.destructive, false);
  assert.equal(capability.needsApproval, false);

  const cases: Array<{ label: string; mode: CollaborationMode; readOnlyProfileName?: string }> = [
    { label: "plan mode", mode: "plan" },
    { label: "ask/build mode", mode: "build" },
    { label: "edit mode", mode: "edit" },
    { label: "yolo mode", mode: "yolo" },
    { label: "read-only profile (dot-research)", mode: "build", readOnlyProfileName: "dot-research" },
    { label: "read-only profile (reviewer)", mode: "plan", readOnlyProfileName: "reviewer" },
  ];

  for (const scenario of cases) {
    const decision = permission.checkPermission(
      {
        toolName: SUBMIT_OUTPUT_TOOL_NAME,
        input: { json: "{}" },
        riskLevel: "low",
        mode: scenario.mode,
        ...(scenario.readOnlyProfileName ? { readOnlyProfileName: scenario.readOnlyProfileName } : {}),
      },
      capability,
      null,
    );
    assert.equal(decision.decision, "allow", `${scenario.label}: expected allow, got ${decision.decision} (${decision.reason})`);
  }
});

// ── End-to-end AgentRuntime tests: instruction injection, self-correction resubmit, plan mode, AiRunRecord persistence ──

function createInMemoryStore(): {
  store: SessionStorePort;
  entries: Map<string, SessionEntryRecord>;
  messages: Map<string, MessageInfo>;
} {
  const entries = new Map<string, SessionEntryRecord>();
  const messages = new Map<string, MessageInfo>();
  const sessions = new Map<string, { id: SessionId; directory: string; time: { created: number; updated: number } }>();
  const store = {
    getSession: async (id: SessionId) => sessions.get(String(id)) ?? null,
    createSession: async (input: { id: SessionId; directory: string }) => {
      const record = {
        id: input.id,
        directory: input.directory,
        time: { created: Date.now(), updated: Date.now() },
      };
      sessions.set(String(input.id), record);
      return record;
    },
    saveSession: async () => undefined,
    updateSession: async () => undefined,
    deleteSession: async () => undefined,
    listSessions: async () => [],
    saveMessage: async (info: MessageInfo) => {
      messages.set(String(info.id), structuredClone(info));
    },
    savePart: async () => undefined,
    messages: async () => [],
    saveSessionEntry: async (entry: SessionEntryRecord) => {
      entries.set(entry.id, structuredClone(entry));
    },
    appendSessionEntryOnce: async (entry: SessionEntryRecord) => {
      if (entries.has(entry.id)) return false;
      entries.set(entry.id, structuredClone(entry));
      return true;
    },
    sessionEntries: async (query: { sessionID: SessionId; type?: string }) =>
      [...entries.values()].filter(
        (entry) => entry.sessionID === query.sessionID && (!query.type || entry.type === query.type),
      ),
  } as unknown as SessionStorePort;
  return { store, entries, messages };
}

function createScriptedModel(
  steps: Array<(request: ModelRequest) => ModelTextResult>,
  captured: ModelRequest[],
): Model {
  let stepIndex = 0;
  return {
    providerId: "fixture",
    modelId: "structured-test",
    options: {},
    promptProfile: "minimal",
    properties: {
      contextWindow: 131_072,
      supportsToolCall: true,
      supportsMidConversationSystem: true,
      inputFormat: { supportsImage: false },
      outputFormat: {},
    },
    optionSpecs: { maxOutputTokens: { max: 2048 }, reasoningLevel: { values: ["default"] } },
    bind() {
      return this;
    },
    async generateText(request: ModelRequest) {
      captured.push(structuredClone({ messages: request.messages, tools: request.tools }));
      const fn = steps[stepIndex++];
      if (!fn) throw new Error(`Unexpected extra model step #${stepIndex}`);
      return fn(request);
    },
    async *streamText(request: ModelRequest) {
      const result = await this.generateText(request);
      for (const toolCall of result.toolCalls ?? []) {
        yield { type: "tool_input_start", id: toolCall.id, toolName: toolCall.name };
        yield { type: "tool_input_delta", id: toolCall.id, delta: JSON.stringify(toolCall.input) };
        yield { type: "tool_input_end", id: toolCall.id };
        yield { type: "tool_call", toolCall };
      }
      if (result.text) yield { type: "text_delta", text: result.text };
      yield { type: "finish", finishReason: result.finishReason, usage: result.usage };
    },
  } as unknown as Model;
}

test("AgentRuntime injects schema instructions, self-corrects submit_output in plan mode, and persists on AiRunRecord", async (t: TestContext) => {
  const temp = await mkdtemp(join(tmpdir(), "orvlet-run-output-"));
  const workspace = await realpath(temp);
  t.after(() => rm(temp, { recursive: true, force: true }));

  const capturedRequests: ModelRequest[] = [];
  const emittedEvents: SessionEvent[] = [];
  const approvalRequests: PermissionBrokerRequest[] = [];
  const { store, entries, messages } = createInMemoryStore();

  const schema = {
    type: "object",
    required: ["verdict", "score"],
    additionalProperties: false,
    properties: {
      verdict: { enum: ["approve", "reject"] },
      score: { type: "integer", minimum: 0, maximum: 100 },
    },
  };

  const model = createScriptedModel(
    [
      // Step 1: Model submits invalid payload (missing required `score` and excess key `extra`).
      () => ({
        text: "",
        finishReason: "tool_calls",
        usage: { inputTokens: 40, outputTokens: 15 },
        toolCalls: [
          {
            id: "call-1",
            name: SUBMIT_OUTPUT_TOOL_NAME,
            input: { json: JSON.stringify({ verdict: "approve", extra: "nope" }) },
          },
        ],
      }),
      // Step 2: Model reads exact field errors and self-corrects.
      (request) => {
        const serialized = JSON.stringify(request.messages);
        assert.match(serialized, /missing required property \\?"score\\?"/u);
        assert.match(serialized, /unexpected property \\?"extra\\?" is not allowed/u);
        return {
          text: "",
          finishReason: "tool_calls",
          usage: { inputTokens: 60, outputTokens: 20 },
          toolCalls: [
            {
              id: "call-2",
              name: SUBMIT_OUTPUT_TOOL_NAME,
              input: { json: JSON.stringify({ verdict: "approve", score: 95 }) },
            },
          ],
        };
      },
      // Step 3: Model finishes turn.
      () => ({
        text: "Submitted structured review output.",
        finishReason: "stop",
        usage: { inputTokens: 70, outputTokens: 10 },
      }),
      // Turn 2 (no outputSchema): model verifies submit_output is NOT offered.
      () => ({
        text: "Plain reply.",
        finishReason: "stop",
        usage: { inputTokens: 20, outputTokens: 5 },
      }),
    ],
    capturedRequests,
  );

  const runtime = new AgentRuntime(
    "session-typed-output" as SessionId,
    {
      mcp: { enabled: false },
      workingDirectory: workspace,
      mode: "build",
      planEnabled: true, // Plan mode active!
      promptProfile: "minimal", // Narrow prompt profile must still offer submit_output!
      modelSelection: { providerId: "fixture", modelId: "structured-test" },
      modelStreaming: "off",
    },
    {
      eventStore: new InMemorySessionEventStore(),
      eventSink: {
        onSessionEvent: (event) => {
          emittedEvents.push(event);
        },
      },
      sessionStore: store,
      modelFactory: () => model,
      permissionBroker: {
        requestPermission: async (request) => {
          approvalRequests.push(request);
          return { decision: "deny", message: "No permission prompt should fire for submit_output" };
        },
      },
    },
  );

  // Turn 1: with outputSchema in plan mode.
  const turn1 = await runtime.executeTurn("Evaluate the patch", undefined, { outputSchema: schema });
  assert.equal(approvalRequests.length, 0, "submit_output never triggers an approval prompt in plan mode");
  assert.deepEqual(turn1.output, { verdict: "approve", score: 95 });

  // Automatic instruction injection & tool visibility.
  const firstStepText = (capturedRequests[0]?.messages ?? [])
    .map((message) => (typeof message.content === "string" ? message.content : JSON.stringify(message.content)))
    .join("\n");
  assert.match(firstStepText, /submit_output/u);
  assert.match(firstStepText, /"verdict"/u);
  assert.ok(
    capturedRequests[0]?.tools?.some((tool) => tool.name === SUBMIT_OUTPUT_TOOL_NAME),
    "submit_output is offered on turns with outputSchema even under minimal profile and plan mode",
  );

  // TurnComplete event carries the validated output.
  const completeEvent = emittedEvents.find((event) => event.type === SessionEventType.TurnComplete);
  assert.deepEqual((completeEvent?.payload as { output?: unknown })?.output, { verdict: "approve", score: 95 });

  // Persisted AiRunRecord carries both outputSchema and validated output.
  const runEntries = [...entries.values()].filter((entry) => entry.type === AI_RUN_SESSION_ENTRY_TYPE);
  assert.equal(runEntries.length, 1);
  const parsedRun = aiRunRecordSchema.parse(runEntries[0]?.data);
  assert.equal(parsedRun.status, "completed");
  assert.deepEqual(parsedRun.outputSchema, schema);
  assert.deepEqual(parsedRun.output, { verdict: "approve", score: 95 });

  // Persisted final assistant message carries structured output for cold hydration.
  const assistantWithStructured = [...messages.values()].find(
    (msg) => msg.role === "assistant" && msg.structured !== undefined,
  );
  assert.deepEqual(assistantWithStructured?.structured, { verdict: "approve", score: 95 });

  // Turn 2: without outputSchema -> submit_output is NOT offered and output is undefined.
  const turn2 = await runtime.executeTurn("Just say hello");
  assert.equal(turn2.output, undefined);
  assert.equal(
    capturedRequests[3]?.tools?.some((tool) => tool.name === SUBMIT_OUTPUT_TOOL_NAME),
    false,
    "submit_output is hidden on turns without outputSchema",
  );

  // Direct handler call without active turn schema rejects cleanly.
  const noSchemaResult = await runtime.getToolExecutor().execute({
    id: "direct-1",
    name: SUBMIT_OUTPUT_TOOL_NAME,
    input: { json: "{}" },
  });
  assert.equal(noSchemaResult.success, false);
  assert.match(noSchemaResult.error?.message ?? "", /not asked for a structured output/u);

  // Oversized >32 KB schema rejected before model is invoked.
  const hugeSchema = { type: "object", description: "z".repeat(RUN_OUTPUT_MAX_SCHEMA_BYTES + 1) };
  await assert.rejects(
    runtime.executeTurn("Run with huge schema", undefined, { outputSchema: hugeSchema }),
    /exceeds the 32,768-byte \(32 KB\) limit/u,
  );
  assert.equal(capturedRequests.length, 4, "rejected schema never invokes the model");
});

test("AgentRuntime records failureReason on AiRunRecord when a turn fails", async (t: TestContext) => {
  const temp = await mkdtemp(join(tmpdir(), "orvlet-run-output-fail-"));
  const workspace = await realpath(temp);
  t.after(() => rm(temp, { recursive: true, force: true }));

  const { store, entries } = createInMemoryStore();
  const captured: ModelRequest[] = [];
  const failingModel = createScriptedModel(
    [
      () => {
        throw new Error("Simulated upstream outage");
      },
    ],
    captured,
  );
  const runtime = new AgentRuntime(
    "session-typed-output-fail" as SessionId,
    {
      mcp: { enabled: false },
      workingDirectory: workspace,
      mode: "build",
      modelSelection: { providerId: "fixture", modelId: "structured-test" },
      modelStreaming: "off",
    },
    {
      eventStore: new InMemorySessionEventStore(),
      sessionStore: store,
      modelFactory: () => failingModel,
    },
  );

  await assert.rejects(runtime.executeTurn("Trigger failure"), /Turn execution failed|Simulated upstream outage/u);
  const runEntries = [...entries.values()].filter((entry) => entry.type === AI_RUN_SESSION_ENTRY_TYPE);
  assert.equal(runEntries.length, 1);
  const parsedRun = aiRunRecordSchema.parse(runEntries[0]?.data);
  assert.equal(parsedRun.status, "failed");
  assert.match(parsedRun.failureReason ?? "", /Simulated upstream outage/u);
});
