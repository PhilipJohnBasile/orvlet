// MCP elicitation asks in the runtime (specs/mcp-elicitation.md).
// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/mcp-elicitation-port.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import type {
  PermissionBrokerRequest,
  PermissionBrokerResult,
  SessionEvent,
} from "@orvlet/contracts";
import { MCP_ELICITATION_TOOL_NAME } from "@orvlet/shared/mcp-elicitation";
import { DenyPermissionBroker } from "../src/permission/broker.ts";
import { createMcpElicitationHandler } from "../src/tool/executor/mcp-elicitation.ts";
import type { ToolExecutorDeps } from "../src/tool/executor/types.ts";
import type { ExecutableToolCall } from "../src/tool/types.ts";

const SCHEMA = {
  type: "object",
  properties: {
    party: { type: "integer", minimum: 1, maximum: 12 },
    note: { type: "string" },
  },
  required: ["party"],
};

function fakeDeps(answer: PermissionBrokerResult | Error | "deny-broker", mode = "full-access") {
  const events: SessionEvent[] = [];
  const requests: PermissionBrokerRequest[] = [];
  const deps = {
    sessionId: "ses_1",
    turnId: "turn_1",
    getMode: () => mode,
    emitEvent: async (event: SessionEvent) => {
      events.push(event);
    },
    permissionBroker:
      answer === "deny-broker"
        ? new DenyPermissionBroker()
        : {
            requestPermission: async (request: PermissionBrokerRequest) => {
              requests.push(request);
              if (answer instanceof Error) throw answer;
              return answer;
            },
          },
  } as unknown as ToolExecutorDeps;
  return { deps, events, requests };
}

const call = {
  id: "call_1",
  name: "mcp__booking__book",
  input: {},
} as unknown as ExecutableToolCall;
const trace = { traceId: "trace_1", turnId: "turn_1" } as never;

function ask(deps: ToolExecutorDeps, signal = new AbortController().signal) {
  return createMcpElicitationHandler(
    deps,
    call,
    trace,
  )({
    mode: "form",
    serverName: "booking",
    message: "How many people?",
    requestedSchema: SCHEMA,
    signal,
  });
}

function askUrl(deps: ToolExecutorDeps, signal = new AbortController().signal) {
  return createMcpElicitationHandler(
    deps,
    call,
    trace,
  )({
    mode: "url",
    serverName: "accounts",
    message: "Authorize account access",
    url: "https://login.example.test/oauth?code=secret-value",
    elicitationId: "opaque-elicitation-id",
    signal,
    deadlineAt: 1_900_000_000_000,
  });
}

test("the ask goes to the broker as McpElicitation with the parsed form, even in Full access", async () => {
  const run = fakeDeps({
    decision: "modify",
    modifiedInput: { action: "accept", content: { party: 3 } },
    resolvedAt: new Date(),
  });
  assert.deepEqual(await ask(run.deps), { action: "accept", content: { party: 3 } });
  const request = run.requests[0]!;
  assert.equal(request.toolName, MCP_ELICITATION_TOOL_NAME);
  assert.equal(request.toolCallId, "call_1");
  assert.equal(request.suggestedPermissionUpdates, undefined);
  const form = (
    request.input as {
      mcpElicitation: {
        serverName: string;
        message: string;
        fields: Array<{ name: string; kind: string; required: boolean }>;
      };
    }
  ).mcpElicitation;
  assert.equal(form.serverName, "booking");
  assert.equal(form.message, "How many people?");
  assert.deepEqual(
    form.fields.map((field) => [field.name, field.kind, field.required]),
    [
      ["party", "number", true],
      ["note", "text", false],
    ],
  );
  const requested = run.events.find((event) => String(event.type).includes("requested"))!;
  assert.equal((requested.payload as { toolName: string }).toolName, MCP_ELICITATION_TOOL_NAME);
  const resolved = run.events.find((event) => String(event.type).includes("resolved"))!;
  // The resolved event never carries the entered values.
  assert.equal((resolved.payload as { modifiedInput?: unknown }).modifiedInput, undefined);
  assert.equal((resolved.payload as { reason?: string }).reason, "Form submitted");
});

test("a plain allow (a permission prompt's answer) or a rule-style answer is never accept", async () => {
  for (const result of [
    { decision: "allow", reason: "Approved once" },
    { decision: "allow", reason: "Approved by reviewer", reviewerApproval: { reviewer: "x" } },
    {
      decision: "allow",
      permissionUpdates: [
        { type: "addRules", behavior: "allow", rules: [{ toolName: MCP_ELICITATION_TOOL_NAME }] },
      ],
    },
    { decision: "modify", modifiedInput: { party: 3 } },
  ] as unknown as PermissionBrokerResult[]) {
    const run = fakeDeps({ ...result, resolvedAt: new Date() });
    assert.deepEqual(await ask(run.deps), { action: "decline" }, JSON.stringify(result));
  }
});

test("reviewer approval metadata cannot substitute for an explicit form or URL action", async () => {
  const result = {
    decision: "modify",
    reviewerApproval: { reviewer: "independent-reviewer" },
    modifiedInput: { action: "accept", content: { party: 3 } },
    resolvedAt: new Date(),
  } as unknown as PermissionBrokerResult;

  assert.deepEqual(await ask(fakeDeps(result).deps), { action: "decline" });
  assert.deepEqual(
    await askUrl(fakeDeps({ ...result, modifiedInput: { action: "accept" } }).deps),
    { action: "decline" },
  );
});

test("decline, cancel, a thrown ask and a headless deny broker never accept", async () => {
  assert.deepEqual(
    await ask(
      fakeDeps({ decision: "modify", modifiedInput: { action: "decline" }, resolvedAt: new Date() })
        .deps,
    ),
    { action: "decline" },
  );
  assert.deepEqual(
    await ask(
      fakeDeps({ decision: "modify", modifiedInput: { action: "cancel" }, resolvedAt: new Date() })
        .deps,
    ),
    { action: "cancel" },
  );
  assert.deepEqual(
    await ask(fakeDeps({ decision: "deny", reason: "no", resolvedAt: new Date() }).deps),
    { action: "decline" },
  );
  assert.deepEqual(await ask(fakeDeps(new Error("stopped")).deps), { action: "cancel" });
  assert.deepEqual(await ask(fakeDeps("deny-broker").deps), { action: "decline" });
});

test("invalid accepted content is cancelled, not sent", async () => {
  for (const content of [{ party: 0 }, {}, { party: 2, extra: "x" }, { party: "2" }]) {
    const run = fakeDeps({
      decision: "modify",
      modifiedInput: { action: "accept", content },
      resolvedAt: new Date(),
    });
    assert.deepEqual(await ask(run.deps), { action: "cancel" }, JSON.stringify(content));
  }
});

test("the caller's abort signal reaches the broker", async () => {
  const controller = new AbortController();
  let seen: AbortSignal | undefined;
  const deps = {
    ...fakeDeps({ decision: "deny", resolvedAt: new Date() }).deps,
    permissionBroker: {
      requestPermission: (_request: PermissionBrokerRequest, options?: { signal?: AbortSignal }) =>
        new Promise<PermissionBrokerResult>((_resolve, reject) => {
          seen = options?.signal;
          options?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
        }),
    },
  } as unknown as ToolExecutorDeps;
  const pending = ask(deps, controller.signal);
  await new Promise((done) => setTimeout(done, 5));
  controller.abort();
  assert.deepEqual(await pending, { action: "cancel" });
  assert.equal(seen, controller.signal);
});

test("an answer that arrives after the call ended is cancelled; the form carries the call's deadline", async () => {
  const controller = new AbortController();
  const run = fakeDeps({
    decision: "modify",
    modifiedInput: { action: "accept", content: { party: 3 } },
    resolvedAt: new Date(),
  });
  const deps = {
    ...run.deps,
    permissionBroker: {
      requestPermission: async (request: PermissionBrokerRequest) => {
        run.requests.push(request);
        controller.abort();
        return {
          decision: "modify",
          modifiedInput: { action: "accept", content: { party: 3 } },
          resolvedAt: new Date(),
        };
      },
    },
  } as unknown as ToolExecutorDeps;
  const answer = await createMcpElicitationHandler(
    deps,
    call,
    trace,
  )({
    serverName: "booking",
    message: "How many?",
    requestedSchema: SCHEMA,
    signal: controller.signal,
    deadlineAt: 1_900_000_000_000,
  });
  assert.deepEqual(answer, { action: "cancel" });
  const form = (run.requests[0]!.input as { mcpElicitation: { expiresAt?: number } })
    .mcpElicitation;
  assert.equal(form.expiresAt, 1_900_000_000_000);
});

test("URL asks use the dedicated live interaction and accept only an explicit content-free open action", async () => {
  const run = fakeDeps({
    decision: "modify",
    modifiedInput: { action: "accept" },
    resolvedAt: new Date(),
  });
  assert.deepEqual(await askUrl(run.deps), { action: "accept" });
  const input = run.requests[0]!.input as {
    mcpElicitationUrl: {
      serverName: string;
      message: string;
      url: string;
      expiresAt: number;
      elicitationId?: string;
    };
  };
  assert.equal(run.requests[0]!.toolName, MCP_ELICITATION_TOOL_NAME);
  assert.equal(input.mcpElicitationUrl.serverName, "accounts");
  assert.equal(input.mcpElicitationUrl.message, "Authorize account access");
  assert.equal(input.mcpElicitationUrl.url, "https://login.example.test/oauth?code=secret-value");
  assert.equal(input.mcpElicitationUrl.expiresAt, 1_900_000_000_000);
  assert.equal(
    input.mcpElicitationUrl.elicitationId,
    undefined,
    "the protocol ID is not exposed to the UI",
  );
  const resolved = run.events.find((event) => String(event.type).includes("resolved"))!;
  assert.equal((resolved.payload as { modifiedInput?: unknown }).modifiedInput, undefined);
  assert.equal((resolved.payload as { reason?: string }).reason, "Link opened");
});

test("permissions, reviewer results, unexpected content, and headless brokers cannot accept URL mode", async () => {
  const answers: Array<[PermissionBrokerResult, { action: "decline" | "cancel" }]> = [
    [{ decision: "allow", reason: "Approved once", resolvedAt: new Date() }, { action: "decline" }],
    [
      {
        decision: "modify",
        reviewerApproval: { reviewer: "x" },
        modifiedInput: { action: "accept" },
        resolvedAt: new Date(),
      } as unknown as PermissionBrokerResult,
      { action: "decline" },
    ],
    [
      {
        decision: "modify",
        modifiedInput: { action: "accept", content: { token: "secret" } },
        resolvedAt: new Date(),
      },
      { action: "cancel" },
    ],
    [
      { decision: "modify", modifiedInput: { action: "open" }, resolvedAt: new Date() },
      { action: "decline" },
    ],
  ];
  for (const [result, expected] of answers) {
    assert.deepEqual(await askUrl(fakeDeps(result).deps), expected);
  }
  assert.deepEqual(await askUrl(fakeDeps("deny-broker").deps), { action: "decline" });
});

test("a URL answer arriving after the tool call aborts is cancelled", async () => {
  const controller = new AbortController();
  const run = fakeDeps({
    decision: "modify",
    modifiedInput: { action: "accept" },
    resolvedAt: new Date(),
  });
  const deps = {
    ...run.deps,
    permissionBroker: {
      requestPermission: async () => {
        controller.abort();
        return { decision: "modify", modifiedInput: { action: "accept" }, resolvedAt: new Date() };
      },
    },
  } as unknown as ToolExecutorDeps;
  assert.deepEqual(await askUrl(deps, controller.signal), { action: "cancel" });
});
