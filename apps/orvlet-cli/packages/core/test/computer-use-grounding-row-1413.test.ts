// Focused local screenshot-grounding behavior for parity row 1413.
import assert from "node:assert/strict";
import test from "node:test";
import {
  ComputerUseGroundTargetModelResponseSchema,
  type ComputerUseGroundingModelPort,
  type ComputerUsePort,
  type ComputerUsePortCommand,
  type Model,
  type ModelResult,
  type ModelRequest,
} from "@orvlet/contracts";
import { COMPUTER_USE_TOOL_NAMES } from "@orvlet/shared";
import { createComputerUseToolEntries } from "../src/tool/handlers/computer-use.js";
import type { ToolExecutionContext, ToolEntry } from "../src/tool/types.js";

const screenshot = {
  mimeType: "image/jpeg",
  data: "aGVsbG8=",
  width: 800,
  height: 600,
};
const foundResponse = JSON.stringify({
  found: true,
  box: { x1: 250, y1: 500, x2: 500, y2: 700 },
  confidence: 0.91,
});

function groundingTool(): ToolEntry {
  const entry = createComputerUseToolEntries({ allowedApps: [] }).find(
    (candidate) => candidate.metadata.name === COMPUTER_USE_TOOL_NAMES.groundTarget,
  );
  assert.ok(entry, "grounding tool is registered");
  return entry;
}

function model(
  response = foundResponse,
  localEndpoint = true,
  supportsImage = true,
  onRequest?: (request: unknown) => void,
): Model {
  return {
    providerId: "local-provider",
    modelId: "ui-vision-model",
    localEndpoint,
    properties: { inputFormat: { supportsImage } },
    optionSpecs: { reasoningLevel: { values: ["low"] }, maxOutputTokens: { max: 1024 } },
    options: {},
    bind() {
      return this;
    },
    async generateText(request: ModelRequest) {
      onRequest?.(request);
      return { text: response, finishReason: "stop", usage: {} } as ModelResult;
    },
    async *streamText() {
      yield { type: "start" };
    },
  } as unknown as Model;
}

function context(options: {
  model: Model;
  commands?: ComputerUsePortCommand[];
  screenshotResult?: unknown;
  onCommand?: (command: ComputerUsePortCommand) => void;
}): ToolExecutionContext {
  const commands = options.commands ?? [];
  const computerUsePort: ComputerUsePort = {
    async execute({ command }) {
      commands.push(command);
      options.onCommand?.(command);
      if (command.method === "screenshot") {
        return { ok: true, result: options.screenshotResult ?? { screenshot } };
      }
      return {
        ok: false,
        error: { code: "unexpected_command", message: "Only screenshot is expected." },
      };
    },
  };
  return {
    model: options.model,
    computerUsePort,
    abortSignal: new AbortController().signal,
    traceId: "trace" as never,
    workspaceRoot: "/work/app",
    workspaceIdentity: "remote:app",
    remoteSessionId: "remote-1",
    sessionId: "session" as never,
    turnId: "turn" as never,
    toolCallId: "ground-call",
  } as unknown as ToolExecutionContext;
}

type TestOutput = { result?: unknown; message?: string; app?: string };
async function invoke(
  tool: ToolEntry,
  input: unknown,
  executionContext: ToolExecutionContext,
): Promise<TestOutput> {
  return (await tool.handler(input, executionContext)) as TestOutput;
}
async function ground(tool: ToolEntry, executionContext: ToolExecutionContext) {
  return invoke(tool, { app: "TextEdit", target: "Save button" }, executionContext);
}

test("local vision grounding returns a validated box in screenshot coordinates and never acts", async () => {
  const commands: ComputerUsePortCommand[] = [];
  let request: unknown;
  const tool = groundingTool();
  const result = await ground(
    tool,
    context({ model: model(foundResponse, true, true, (value) => (request = value)), commands }),
  );

  assert.equal(tool.permission?.permission, "computer_use");
  assert.equal(tool.permission?.needsApproval, true);
  assert.equal(tool.permission?.riskLevel, "high");
  assert.deepEqual(commands, [{ method: "screenshot", app: "TextEdit" }]);
  assert.equal(result.app, "TextEdit");
  assert.deepEqual(result.result, {
    target: "Save button",
    coordinateSpace: "app window screenshot pixels",
    imageWidth: 800,
    imageHeight: 600,
    box: { x: 200, y: 300, width: 200, height: 120 },
    center: { x: 300, y: 360 },
    modelConfidence: 0.91,
    groundingModel: { providerId: "local-provider", modelId: "ui-vision-model", route: "session_model" },
    suggestionOnly: true,
  });
  const sent = request as {
    messages: Array<{ role: string; content: unknown }>;
    responseJsonSchema?: unknown;
  };
  assert.ok(sent.responseJsonSchema);
  const userMessage = sent.messages.find((message) => message.role === "user");
  assert.ok(userMessage);
  assert.deepEqual(userMessage.content, [
    { type: "text", text: "Target to locate: Save button" },
    {
      type: "image",
      mediaType: "image/jpeg",
      dataUrl: "data:image/jpeg;base64,aGVsbG8=",
      detail: "high",
      source: {
        id: "computer-use-grounding",
        kind: "inline",
        placeholder: "App window for visual grounding",
      },
    },
  ]);
});

test("remote and non-vision models are refused before reading the app window", async () => {
  for (const selectedModel of [
    model(foundResponse, false, true),
    model(foundResponse, true, false),
  ]) {
    let called = false;
    const configured = {
      ...selectedModel,
      async generateText() {
        called = true;
        return { text: foundResponse, finishReason: "stop", usage: {} } as ModelResult;
      },
    } as unknown as Model;
    const commands: ComputerUsePortCommand[] = [];
    const result = await ground(groundingTool(), context({ model: configured, commands }));
    assert.equal(result.result, false);
    assert.deepEqual(commands, []);
    assert.equal(called, false);
  }
});

test("invalid screenshot data is rejected before local inference", async () => {
  let called = false;
  const result = await ground(
    groundingTool(),
    context({
      model: model(foundResponse, true, true, () => (called = true)),
      screenshotResult: { screenshot: { ...screenshot, data: "not-base64" } },
    }),
  );
  assert.equal(result.result, false);
  assert.equal(called, false);
});

test("not-found and out-of-bounds model results fail closed", async () => {
  const invalidResponses = [
    "not-json",
    JSON.stringify({ found: false, box: null, confidence: 0 }),
    JSON.stringify({
      found: true,
      box: { x1: 900, y1: 500, x2: 1100, y2: 700 },
      confidence: 0.8,
    }),
    JSON.stringify({
      found: true,
      box: { x1: 100, y1: 200, x2: 300, y2: 400 },
      confidence: 1.2,
    }),
  ];
  for (const responseText of invalidResponses) {
    const result = await ground(groundingTool(), context({ model: model(responseText) }));
    assert.equal(result.result, false);
  }
});

test("cancellation is passed to the local model request", async () => {
  const controller = new AbortController();
  let receivedSignal: AbortSignal | undefined;
  const cancelledModel = {
    ...model(),
    async generateText(request: { abortSignal?: AbortSignal }) {
      receivedSignal = request.abortSignal;
      controller.abort();
      throw new Error("cancelled");
    },
  } as unknown as Model;
  const executionContext = {
    ...context({ model: cancelledModel }),
    abortSignal: controller.signal,
  } as ToolExecutionContext;
  const result = await ground(groundingTool(), executionContext);
  assert.equal(receivedSignal, controller.signal);
  assert.equal(result.result, false);
  assert.match(result.message ?? "", /cancelled/iu);
});

test("the production built-in registry registers grounding with the existing app approval path", async () => {
  const { registerBuiltInTools } = await import("../src/tool/handlers/index.js");
  const { createToolRegistry } = await import("../src/tool/registry.js");
  const registry = createToolRegistry();
  registerBuiltInTools(registry, {
    computerUse: { allowedApps: [] },
    allowedTools: [COMPUTER_USE_TOOL_NAMES.groundTarget],
  });
  const entry = registry.get(COMPUTER_USE_TOOL_NAMES.groundTarget);
  assert.ok(entry);
  assert.equal(entry.metadata.readOnly, false, "plan mode cannot bypass app approval");
  assert.equal(entry.permission?.denyPriority, "beforeAsk");
  assert.equal(entry.permission?.ruleKey, "ComputerUse");
  assert.deepEqual(await entry.prepareApproval?.({ app: "TextEdit", target: "Save" }), {
    gate: "ask",
  });
  const commands: ComputerUsePortCommand[] = [];
  const result = await ground(entry, context({ model: model(), commands }));
  assert.equal((result.result as { suggestionOnly: boolean }).suggestionOnly, true);
  assert.deepEqual(commands, [{ method: "screenshot", app: "TextEdit" }]);
  const disabled = createToolRegistry();
  registerBuiltInTools(disabled, { allowedTools: [COMPUTER_USE_TOOL_NAMES.groundTarget] });
  assert.equal(
    disabled.has(COMPUTER_USE_TOOL_NAMES.groundTarget),
    false,
    "Computer Use must be enabled",
  );
  const denied = createToolRegistry();
  registerBuiltInTools(denied, {
    computerUse: { allowedApps: [] },
    disallowedTools: [COMPUTER_USE_TOOL_NAMES.groundTarget],
  });
  assert.equal(
    denied.has(COMPUTER_USE_TOOL_NAMES.groundTarget),
    false,
    "tool deny filter stays authoritative",
  );
  const allowed = createComputerUseToolEntries({ allowedApps: ["TextEdit"] }).find(
    (entry) => entry.metadata.name === COMPUTER_USE_TOOL_NAMES.groundTarget,
  )!;
  assert.deepEqual(await allowed.prepareApproval?.({ app: "TextEdit", target: "Save" }), {
    gate: "proceed",
  });
  assert.deepEqual(await allowed.prepareApproval?.({ app: "Mail", target: "Send" }), {
    gate: "ask",
  });
  const rulePolicy = allowed.resolvePermissionRulePolicy?.({ app: "TextEdit" });
  assert.equal(
    rulePolicy?.evaluateRules?.("allow", [{ toolName: "ComputerUse", ruleContent: "Mail" }]),
    false,
  );
  assert.equal(
    rulePolicy?.evaluateRules?.("allow", [{ toolName: "ComputerUse", ruleContent: "TextEdit" }]),
    true,
  );
});

test("capture preserves the admitted task/run/call/abort context and does not leak the screenshot", async () => {
  const execution = context({ model: model() });
  let captured: unknown;
  execution.computerUsePort = {
    async execute(request) {
      captured = request;
      return { ok: true, result: { screenshot } };
    },
  };
  const result = await ground(groundingTool(), execution);
  const request = captured as {
    sessionId: string;
    turnId: string;
    toolCallId: string;
    signal: AbortSignal;
    command: ComputerUsePortCommand;
  };
  assert.equal(request.sessionId, execution.sessionId);
  assert.equal(request.turnId, execution.turnId);
  assert.equal(request.toolCallId, execution.toolCallId);
  assert.equal(request.signal, execution.abortSignal);
  assert.deepEqual(request.command, { method: "screenshot", app: "TextEdit" });
  assert.equal(
    "screenshot" in result,
    false,
    "only bounded suggestions are returned to the task model",
  );
});

test("late capture and inference cannot return a suggestion into a changed scope", async () => {
  for (const phase of ["capture", "inference"] as const) {
    for (const mutation of [
      "session",
      "turn",
      "port",
      "model",
      "call",
      "workspace",
      "path",
      "remote",
    ] as const) {
      const execution = context({ model: model() });
      let inferenceCalled = false;
      const changeScope = () => {
        if (mutation === "session") execution.sessionId = "other-session" as never;
        if (mutation === "turn") execution.turnId = "other-turn" as never;
        if (mutation === "call") execution.toolCallId = "other-call";
        if (mutation === "workspace") execution.workspaceIdentity = "another-workspace";
        if (mutation === "path") execution.workspaceRoot = "/work/another";
        if (mutation === "remote") execution.remoteSessionId = "another-remote";
        if (mutation === "port")
          execution.computerUsePort = {
            async execute() {
              throw new Error("Must not capture again");
            },
          };
        if (mutation === "model") execution.model = model();
      };
      execution.model = {
        ...model(),
        async generateText() {
          inferenceCalled = true;
          if (phase === "inference") changeScope();
          return { text: foundResponse, finishReason: "stop", usage: {} } as ModelResult;
        },
      } as unknown as Model;
      execution.computerUsePort = {
        async execute() {
          if (phase === "capture") changeScope();
          return { ok: true, result: { screenshot } };
        },
      };
      const result = await ground(groundingTool(), execution);
      assert.equal(result.result, false, `${phase}/${mutation}`);
      assert.match(result.message ?? "", /stale_scope/u);
      assert.equal(inferenceCalled, phase === "inference");
    }
  }
});

test("abort before capture and during either awaited request refuses late success", async () => {
  for (const phase of ["before", "capture", "inference"] as const) {
    const controller = new AbortController();
    const commands: ComputerUsePortCommand[] = [];
    const execution = context({ model: model(), commands });
    execution.abortSignal = controller.signal;
    if (phase === "before") controller.abort();
    execution.computerUsePort = {
      async execute({ command }) {
        commands.push(command);
        if (phase === "capture") controller.abort();
        return { ok: true, result: { screenshot } };
      },
    };
    execution.model = {
      ...model(),
      async generateText() {
        if (phase === "inference") controller.abort();
        return { text: foundResponse, finishReason: "stop", usage: {} } as ModelResult;
      },
    } as unknown as Model;
    const result = await ground(groundingTool(), execution);
    assert.equal(result.result, false, phase);
    assert.match(result.message ?? "", /cancelled/u);
    assert.equal(commands.length, phase === "before" ? 0 : 1);
  }
});

test("invalid geometry, response size, screenshots and inputs fail closed", async () => {
  const invalidBoxes = [
    { x1: 0, y1: 0, x2: 0, y2: 1000 },
    { x1: -100, y1: 0, x2: 200, y2: 200 },
    { x1: 0, y1: 900, x2: 200, y2: 1100 },
    { x1: 300, y1: 300, x2: 200, y2: 400 },
    { x1: 0.5, y1: 0, x2: 200, y2: 200 },
    { x: 0, y: 0, width: 0.2, height: 0.2 },
    { x1: 0, y1: 0, x2: 1000, y2: 1000, instruction: "click" },
  ];
  for (const box of invalidBoxes) {
    const result = await ground(
      groundingTool(),
      context({ model: model(JSON.stringify({ found: true, box, confidence: 0.5 })) }),
    );
    assert.equal(result.result, false);
  }
  for (const image of [
    { ...screenshot, width: 0 },
    { ...screenshot, height: 0.5 },
    { ...screenshot, width: 20_000 },
    { ...screenshot, mimeType: "text/html" },
    { ...screenshot, data: "aGVsbG8" },
  ]) {
    let inferred = false;
    const result = await ground(
      groundingTool(),
      context({
        model: model(foundResponse, true, true, () => {
          inferred = true;
        }),
        screenshotResult: { screenshot: image },
      }),
    );
    assert.equal(result.result, false);
    assert.equal(inferred, false);
  }
  const huge = await ground(groundingTool(), context({ model: model(" ".repeat(8_001)) }));
  assert.equal(huge.result, false);
  const execution = context({ model: model() });
  const noTurn = { ...execution, turnId: undefined };
  assert.equal((await ground(groundingTool(), noTurn)).result, false);
  assert.equal(
    (await invoke(groundingTool(), { app: "TextEdit", target: " " }, execution)).result,
    false,
  );
  assert.equal(
    (await invoke(groundingTool(), { app: "TextEdit", target: "a".repeat(2_001) }, execution))
      .result,
    false,
  );
});

test("deferred capture and model replies are refused after cancellation or run replacement", async () => {
  for (const phase of ["capture", "model"] as const) {
    for (const cancel of [true, false]) {
      let release!: () => void;
      let started!: () => void;
      const pending = new Promise<void>((resolve) => {
        release = resolve;
      });
      const entered = new Promise<void>((resolve) => {
        started = resolve;
      });
      const controller = new AbortController();
      const execution = context({ model: model() });
      execution.abortSignal = controller.signal;
      execution.computerUsePort = {
        async execute() {
          if (phase === "capture") {
            started();
            await pending;
          }
          return { ok: true, result: { screenshot } };
        },
      };
      execution.model = {
        ...model(),
        async generateText() {
          if (phase === "model") {
            started();
            await pending;
          }
          return { text: foundResponse, finishReason: "stop", usage: {} } as ModelResult;
        },
      } as unknown as Model;
      const reply = ground(groundingTool(), execution);
      await entered;
      if (cancel) controller.abort();
      else execution.turnId = "next-turn" as never;
      release();
      const result = await reply;
      assert.equal(result.result, false);
      assert.match(result.message ?? "", cancel ? /cancelled/u : /stale_scope/u);
    }
  }
});

test("undeclared local models and capture denial fail closed without inference", async () => {
  const undeclared = { ...model(), localEndpoint: undefined } as Model;
  const execution = context({ model: undeclared, commands: [] });
  assert.equal((await ground(groundingTool(), execution)).result, false);
  let inferenceCalled = false;
  execution.model = model(foundResponse, true, true, () => {
    inferenceCalled = true;
  });
  execution.computerUsePort = {
    async execute() {
      return {
        ok: false,
        error: { code: "permission_denied", message: "This app is not allowed." },
      };
    },
  };
  const result = await ground(groundingTool(), execution);
  assert.equal(result.result, false);
  assert.equal(inferenceCalled, false);
  assert.match(result.message ?? "", /permission_denied/u);
  for (const image of [
    { ...screenshot, width: 10_000, height: 10_000 },
    { ...screenshot, data: "AB==" },
  ]) {
    assert.equal(
      (
        await ground(
          groundingTool(),
          context({ model: model(), screenshotResult: { screenshot: image } }),
        )
      ).result,
      false,
    );
  }
});

function groundingPort(options: {
  selected?: () => { providerId: string; modelId: string } | undefined;
  response?: string;
  onGenerate?: (input: Parameters<ComputerUseGroundingModelPort["generate"]>[0]) => void;
} = {}): ComputerUseGroundingModelPort {
  return {
    select: options.selected ?? (() => ({ providerId: "orvlet-engine", modelId: "ui-grounding-vl" })),
    async generate(input) {
      options.onGenerate?.(input);
      return { text: options.response ?? foundResponse, finishReason: "stop" };
    },
  };
}

test("a task model that is not a local vision model routes grounding to the configured local vision model", async () => {
  for (const taskModel of [model(foundResponse, false, true), model(foundResponse, true, false)]) {
    let taskModelCalled = false;
    const configured = {
      ...taskModel,
      async generateText() {
        taskModelCalled = true;
        return { text: foundResponse, finishReason: "stop", usage: {} } as ModelResult;
      },
    } as unknown as Model;
    const commands: ComputerUsePortCommand[] = [];
    let sent: Parameters<ComputerUseGroundingModelPort["generate"]>[0] | undefined;
    const execution = context({ model: configured, commands });
    execution.computerUseGroundingModelPort = groundingPort({ onGenerate: (input) => (sent = input) });
    const result = await ground(groundingTool(), execution);
    const located = result.result as { center: unknown; groundingModel: unknown; suggestionOnly: boolean };
    assert.deepEqual(located.center, { x: 300, y: 360 });
    assert.deepEqual(located.groundingModel, {
      providerId: "orvlet-engine",
      modelId: "ui-grounding-vl",
      route: "local_vision_model",
    });
    assert.equal(located.suggestionOnly, true);
    assert.equal(taskModelCalled, false, "the screenshot never reaches the task model");
    assert.deepEqual(commands, [{ method: "screenshot", app: "TextEdit" }]);
    assert.ok(sent);
    assert.deepEqual(sent.model, { providerId: "orvlet-engine", modelId: "ui-grounding-vl" });
    assert.equal(sent.abortSignal, execution.abortSignal);
    assert.ok(sent.responseJsonSchema);
    const user = sent.messages.find((message) => message.role === "user");
    assert.ok(Array.isArray(user?.content));
    assert.ok((user.content as Array<{ type: string }>).some((block) => block.type === "image"));
  }
});

test("a task model that is a local vision model is preferred over the configured route", async () => {
  let routed = false;
  const execution = context({ model: model() });
  execution.computerUseGroundingModelPort = groundingPort({ onGenerate: () => (routed = true) });
  const result = await ground(groundingTool(), execution);
  assert.equal(routed, false);
  assert.equal((result.result as { groundingModel: { route: string } }).groundingModel.route, "session_model");
});

test("no configured local vision model refuses before capture; a changed route refuses the late result", async () => {
  const commands: ComputerUsePortCommand[] = [];
  const none = context({ model: model(foundResponse, false, true), commands });
  none.computerUseGroundingModelPort = groundingPort({ selected: () => undefined });
  const refused = await ground(groundingTool(), none);
  assert.equal(refused.result, false);
  assert.match(refused.message ?? "", /local_vision_required/u);
  assert.deepEqual(commands, []);

  for (const change of ["catalog", "port"] as const) {
    let selected: { providerId: string; modelId: string } | undefined = {
      providerId: "orvlet-engine",
      modelId: "ui-grounding-vl",
    };
    const execution = context({ model: model(foundResponse, false, true) });
    execution.computerUseGroundingModelPort = groundingPort({
      selected: () => selected,
      onGenerate: () => {
        if (change === "catalog") selected = { providerId: "orvlet-engine", modelId: "another-vl" };
        else execution.computerUseGroundingModelPort = groundingPort();
      },
    });
    const result = await ground(groundingTool(), execution);
    assert.equal(result.result, false, change);
    assert.match(result.message ?? "", /stale_scope/u);
  }
});

test("the routed model's malformed or not-found answer fails closed", async () => {
  for (const response of ["not-json", JSON.stringify({ found: false, box: null, confidence: 0.1 })]) {
    const execution = context({ model: model(foundResponse, false, true) });
    execution.computerUseGroundingModelPort = groundingPort({ response });
    const result = await ground(groundingTool(), execution);
    assert.equal(result.result, false);
    assert.equal("center" in (result as object), false);
  }
});

test("the runtime route selects only enabled local vision catalog entries and rechecks before sending", async () => {
  const { createComputerUseGroundingModelPort } = await import("../src/runtime/computer-use-grounding-model.js");
  let entries = [
    { providerId: "cloud", modelId: "big", reasoningLevels: ["low"] },
    { providerId: "lmstudio", modelId: "disabled-vl", reasoningLevels: ["low"], localVision: true, disabledReason: "offline" },
    { providerId: "lmstudio", modelId: "rejecting-vl", reasoningLevels: ["low"], localVision: true },
    { providerId: "orvlet-engine", modelId: "ui-grounding-vl", reasoningLevels: ["low"], localVision: true },
  ];
  const runtime = {
    modelCatalogPort: { listModels: () => entries },
    imageRejectingModels: new Set(["lmstudio/rejecting-vl"]),
  };
  const port = createComputerUseGroundingModelPort(runtime as never);
  assert.deepEqual(port.select(), { providerId: "orvlet-engine", modelId: "ui-grounding-vl" });
  entries = entries.filter((entry) => entry.modelId !== "ui-grounding-vl");
  assert.equal(port.select(), undefined);
  await assert.rejects(
    port.generate({
      model: { providerId: "orvlet-engine", modelId: "ui-grounding-vl" },
      messages: [],
      responseJsonSchema: {},
      maxOutputTokens: 16,
      temperature: 0,
      abortSignal: new AbortController().signal,
    }),
    /no longer available/u,
  );
});

// Mirrors packages/desktop/native/orvlet-engine/Sources/OrvletEngine/StructuredOutputSchema.swift:
// the keywords it compiles, its refusal of bounds on type number, and its rule that a combinator
// cannot share a node with other constraint keywords. The live row 1413 run failed every call
// with grounding_failed because the response schema used oneOf and number bounds.
const ENGINE_KEYWORDS = new Set([
  "type", "properties", "required", "additionalProperties", "items", "minItems", "maxItems",
  "minLength", "maxLength", "minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "enum",
  "const", "anyOf", "allOf", "$ref", "$defs", "definitions",
]);
const ENGINE_ANNOTATIONS = new Set([
  "title", "description", "default", "examples", "$schema", "$id", "$comment", "deprecated", "readOnly", "writeOnly",
]);
function engineSubsetIssues(node: unknown, path = "#"): string[] {
  if (!node || typeof node !== "object" || Array.isArray(node)) return [];
  const object = node as Record<string, unknown>;
  const issues: string[] = [];
  for (const key of Object.keys(object))
    if (!ENGINE_KEYWORDS.has(key) && !ENGINE_ANNOTATIONS.has(key)) issues.push(`${path}: unsupported ${key}`);
  const types = object.type === undefined ? [] : Array.isArray(object.type) ? object.type : [object.type];
  if (types.includes("number"))
    for (const key of ["minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum"])
      if (object[key] !== undefined) issues.push(`${path}: ${key} on number`);
  for (const combinator of ["anyOf", "allOf"]) {
    if (object[combinator] === undefined) continue;
    const constraints = Object.keys(object).filter((key) => ENGINE_KEYWORDS.has(key));
    if (constraints.length !== 1) issues.push(`${path}: ${combinator} combined with ${constraints.join(",")}`);
    (object[combinator] as unknown[]).forEach((branch, index) => issues.push(...engineSubsetIssues(branch, `${path}/${combinator}/${index}`)));
  }
  for (const [name, child] of Object.entries((object.properties as Record<string, unknown> | undefined) ?? {}))
    issues.push(...engineSubsetIssues(child, `${path}/properties/${name}`));
  return issues;
}
/** Minimal validator for the engine subset (the core validator has no anyOf), enough to show the grammar admits every valid answer. */
function admits(schema: unknown, value: unknown): boolean {
  const node = schema as Record<string, unknown>;
  if (Array.isArray(node.anyOf)) return node.anyOf.some((branch) => admits(branch, value));
  switch (node.type) {
    case "null": return value === null;
    case "boolean": return typeof value === "boolean";
    case "number": return typeof value === "number" && Number.isFinite(value);
    case "integer":
      return Number.isInteger(value) && (node.minimum === undefined || (value as number) >= (node.minimum as number)) &&
        (node.maximum === undefined || (value as number) <= (node.maximum as number));
    case "object": {
      if (!value || typeof value !== "object" || Array.isArray(value)) return false;
      const properties = (node.properties ?? {}) as Record<string, unknown>;
      const record = value as Record<string, unknown>;
      if (((node.required ?? []) as string[]).some((name) => !(name in record))) return false;
      if (node.additionalProperties === false && Object.keys(record).some((name) => !(name in properties))) return false;
      return Object.entries(record).every(([name, child]) => !(name in properties) || admits(properties[name], child));
    }
    default: return false;
  }
}

test("both routes ask the grounding model for greedy decoding", async () => {
  const temperatures: unknown[] = [];
  await ground(groundingTool(), context({ model: model(foundResponse, true, true, (value) => temperatures.push((value as { temperature?: unknown }).temperature)) }));
  const routed = context({ model: model(foundResponse, false, true) });
  routed.computerUseGroundingModelPort = groundingPort({ onGenerate: (input) => temperatures.push(input.temperature) });
  await ground(groundingTool(), routed);
  assert.deepEqual(temperatures, [0, 0]);
});

test("both routes send a response schema the Orvlet Engine compiles and that admits every valid answer", async () => {
  const schemas: unknown[] = [];
  await ground(groundingTool(), context({ model: model(foundResponse, true, true, (value) => schemas.push((value as { responseJsonSchema?: unknown }).responseJsonSchema)) }));
  const routed = context({ model: model(foundResponse, false, true) });
  routed.computerUseGroundingModelPort = groundingPort({ onGenerate: (input) => schemas.push(input.responseJsonSchema) });
  await ground(groundingTool(), routed);
  assert.equal(schemas.length, 2);
  for (const schema of schemas) {
    assert.deepEqual(engineSubsetIssues(schema), [], "no oneOf, no number bounds, no unsupported keyword");
    for (const valid of [
      { found: true, box: { x1: 0, y1: 0, x2: 1000, y2: 1000 }, confidence: 0 },
      { found: true, box: { x1: 250, y1: 500, x2: 500, y2: 700 }, confidence: 0.91 },
      { found: false, box: null, confidence: 1 },
    ]) {
      assert.equal(ComputerUseGroundTargetModelResponseSchema.safeParse(valid).success, true);
      assert.equal(admits(schema, valid), true, JSON.stringify(valid));
    }
    for (const invalid of [{ found: true, box: { x1: 0, y1: 0, x2: 1001, y2: 10 }, confidence: 1 }, { found: true, box: { x1: 0.5, y1: 0, x2: 10, y2: 10 }, confidence: 1 }, { found: true, box: "x", confidence: 1 }, { found: true, confidence: 1 }, { found: false, box: null, confidence: 1, extra: 1 }])
      assert.equal(admits(schema, invalid), false, JSON.stringify(invalid));
    // Grid bounds are integer bounds the engine enforces; confidence bounds reach the model as text.
    const box = (schema as { properties: { box: { anyOf: Array<{ properties?: Record<string, unknown> }> } } }).properties.box.anyOf[0]!.properties!;
    for (const corner of ["x1", "y1", "x2", "y2"]) assert.deepEqual([(box[corner] as { type: string }).type, (box[corner] as { minimum: number }).minimum, (box[corner] as { maximum: number }).maximum], ["integer", 0, 1000]);
    assert.match(JSON.stringify(schema), /Must satisfy minimum 0, maximum 1/u);
  }
  const outOfRange = await ground(groundingTool(), context({ model: model(JSON.stringify({ found: true, box: { x1: 100, y1: 100, x2: 200, y2: 200 }, confidence: 1.5 })) }));
  assert.match(String(outOfRange.message), /invalid_grounding/u);
});
