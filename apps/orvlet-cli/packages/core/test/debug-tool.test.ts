// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/debug-tool.test.ts
// The Debug tool entry from specs/debugging.md against a fake DebugToolPort.
import assert from "node:assert/strict";
import test from "node:test";
import {
  DEBUG_TOOL_NAME,
  DebugToolOutputSchema,
  type DebugResumeOutcome,
  type DebugSessionSummary,
  type DebugToolPort,
  type PermissionRuleset,
} from "@orvlet/contracts";
import {
  createDebugToolEntry,
  resolveDebugPermissionCapability,
  resolveDebugRulePolicy,
  validateDebugInput,
} from "../src/tool/handlers/debug.ts";
import { timeoutSecondsOf } from "../src/tool/handlers/debug-actions.ts";
import { registerBuiltInTools } from "../src/tool/handlers/index.ts";
import { resolveTimeoutMs } from "../src/tool/executor/timeout.ts";
import { resolveRuntimePermissionCapability } from "../src/tool/executor/permission-capability.ts";
import { PermissionService } from "../src/permission/service.ts";
import type { ToolExecutionContext } from "../src/tool/types.ts";

const ROOT = "/workspace/project";

function context(): ToolExecutionContext {
  return {
    toolCallId: "call_1",
    traceId: "trace_1",
    abortSignal: new AbortController().signal,
    workingDirectory: ROOT,
    workspaceRoot: ROOT,
    sessionId: "session_1",
  } as unknown as ToolExecutionContext;
}

const stoppedSession: DebugSessionSummary = {
  id: "1",
  adapter: "debugpy",
  childIds: [],
  state: "stopped",
  request: "launch",
  program: `${ROOT}/app/cart.py`,
  stop: { reason: "breakpoint", threadId: 1, frameId: 7, frameName: "total_price", path: `${ROOT}/app/cart.py`, line: 12 },
};

const stopOutcome: DebugResumeOutcome = {
  outcome: "stopped",
  session: stoppedSession,
  details: {
    frames: [
      { id: 7, name: "total_price", path: `${ROOT}/app/cart.py`, line: 12, column: 1 },
      { id: 8, name: "<module>", path: `${ROOT}/app/cart.py`, line: 30, column: 1 },
    ],
    scopeName: "Locals",
    variables: [
      { name: "items", value: "[3, 4]", type: "list", variablesReference: 5 },
      { name: "total", value: "7", type: "int", variablesReference: 0 },
    ],
  },
  output: "loading cart\n",
};

function fakePort(overrides: Partial<DebugToolPort> = {}): DebugToolPort & { calls: unknown[] } {
  const calls: unknown[] = [];
  const port: DebugToolPort = {
    availableAdapters: () => [{ name: "debugpy", command: "/usr/bin/python3", transport: "stdio", source: "builtin" }],
    launch: async (request, options) => {
      calls.push(["launch", request, options.timeoutMs]);
      return { status: "ok", value: stopOutcome };
    },
    attach: async () => ({ status: "failed", code: "adapter_error", message: "attach refused" }),
    setBreakpoint: async (request) => {
      calls.push(["setBreakpoint", request]);
      return { status: "ok", value: [{ kind: "source", path: request.path!, line: request.line!, verified: false, message: "pending until a debug session starts" }] };
    },
    removeBreakpoint: async () => ({ status: "ok", value: [] }),
    resume: async (request, options) => {
      calls.push(["resume", request, options.timeoutMs]);
      return { status: "ok", value: { outcome: "running", session: { ...stoppedSession, state: "running", stop: undefined } } };
    },
    pause: async () => ({ status: "ok", value: stopOutcome }),
    threads: async () => ({ status: "ok", value: [{ id: 1, name: "MainThread" }] }),
    stackTrace: async () => ({ status: "ok", value: { threadId: 1, frames: stopOutcome.details!.frames, totalFrames: 9 } }),
    scopes: async () => ({ status: "ok", value: { frameId: 7, scopes: [{ name: "Locals", variablesReference: 5, expensive: false }] } }),
    variables: async () => ({ status: "ok", value: [] }),
    evaluate: async (request) => ({ status: "ok", value: { result: "14", type: "int", variablesReference: 0, ...(request.expression === "x" ? {} : {}) } }),
    output: () => ({ status: "failed", code: "no_session", message: "No debug session. Start one with action launch or attach." }),
    terminate: async () => ({ status: "ok", value: [{ ...stoppedSession, state: "terminated", stop: undefined, exitCode: 0 }] }),
    sessions: () => [stoppedSession],
    describe: () => stoppedSession,
    ...overrides,
  };
  return Object.assign(port, { calls });
}

async function run(port: DebugToolPort, input: Record<string, unknown>) {
  const entry = createDebugToolEntry(port);
  return entry.handler(input, context()) as Promise<Record<string, unknown>>;
}

test("launch resolves paths, passes the timeout and formats the stop for the card", async () => {
  const port = fakePort();
  const output = await run(port, { action: "launch", program: "app/cart.py", args: ["--fast"], timeout: 45 });
  assert.equal(DebugToolOutputSchema.safeParse(output).success, true);
  const [, request, timeoutMs] = port.calls[0] as [string, Record<string, unknown>, number];
  assert.equal(request.program, `${ROOT}/app/cart.py`);
  assert.equal(request.cwd, ROOT);
  assert.equal(timeoutMs, 45_000);
  assert.equal(
    output.text,
    [
      "Session 1 (debugpy): stopped (breakpoint) at app/cart.py:12 in total_price",
      "Stack:",
      "  #7 total_price  app/cart.py:12",
      "  #8 <module>  app/cart.py:30",
      "Locals:",
      "  items (list) = [3, 4] [ref 5]",
      "  total (int) = 7",
      "Output:",
      "  loading cart",
    ].join("\n"),
  );
  assert.equal(output.sessionId, "1");
  assert.equal(output.state, "stopped");
});

test("a step that does not stop reports still running, not an error", async () => {
  const port = fakePort();
  const output = await run(port, { action: "step_over" });
  assert.equal(output.status, "running");
  assert.match(String(output.text), /still running after 30 s/u);
  assert.deepEqual((port.calls[0] as unknown[])[1], { kind: "next" });
});

test("port failures become tool errors with the adapter's message", async () => {
  const attach = await run(fakePort(), { action: "attach", pid: 42 });
  assert.deepEqual(attach, { result: false, errorCode: 1, message: "attach refused" });
  const output = await run(fakePort(), { action: "output" });
  assert.equal(output.result, false);
  assert.match(String(output.message), /Start one with action launch/u);
});

test("read results and breakpoints use the documented sections", async () => {
  const stack = await run(fakePort(), { action: "stack_trace" });
  assert.match(String(stack.text), /^Stack \(thread 1\):\n {2}#7 total_price {2}app\/cart\.py:12/mu);
  assert.match(String(stack.text), /\(2 of 9 frames; raise levels for more\)/u);
  const evaluated = await run(fakePort(), { action: "evaluate", expression: "total * 2" });
  assert.match(String(evaluated.text), /Result:\n {2}total \* 2 \(int\) = 14/u);
  const breakpoint = await run(fakePort(), { action: "set_breakpoint", file: "app/cart.py", line: 12 });
  assert.match(String(breakpoint.text), /Breakpoints:\n {2}app\/cart\.py:12 — not verified: pending/u);
});

test("approvals: read actions and debugger-state actions do not ask; running code does", () => {
  for (const action of ["stack_trace", "threads", "scopes", "variables", "output", "sessions"]) {
    const capability = resolveDebugPermissionCapability({ action });
    assert.equal(capability?.readOnly, true, action);
    assert.equal(capability?.needsApproval, false, action);
    assert.equal(capability?.permission?.permission, "read", action);
  }
  for (const action of ["pause", "terminate", "remove_breakpoint"]) {
    assert.equal(resolveDebugPermissionCapability({ action })?.needsApproval, false, action);
    assert.equal(resolveDebugPermissionCapability({ action })?.readOnly, false, action);
  }
  assert.equal(resolveDebugPermissionCapability({ action: "set_breakpoint", file: "a.py", line: 1 })?.needsApproval, false);
  for (const input of [
    { action: "launch", program: "a.py" },
    { action: "attach", pid: 1 },
    { action: "evaluate", expression: "x" },
    { action: "continue" },
    { action: "step_over" },
    { action: "step_in" },
    { action: "step_out" },
    { action: "set_breakpoint", file: "a.py", line: 1, condition: "os.system('x')" },
    { action: "set_breakpoint", file: "a.py", line: 1, hit_condition: "3" },
  ]) {
    assert.equal(resolveDebugPermissionCapability(input), undefined, JSON.stringify(input));
  }
  const entry = createDebugToolEntry(fakePort());
  assert.equal(entry.permission.needsApproval, true);
  assert.equal(entry.permission.riskLevel, "high");
  assert.equal(entry.permission.askOptions, undefined);
  const policy = resolveDebugRulePolicy();
  assert.equal(policy.evaluateRules("allow", [{ toolName: DEBUG_TOOL_NAME }]), true);
  assert.equal(policy.evaluateRules("allow", [{ toolName: DEBUG_TOOL_NAME, ruleContent: "launch" }]), false);
});

test("input validation names what is missing", () => {
  assert.match(String((validateDebugInput({ action: "launch" }) as { message: string }).message), /needs program/u);
  assert.match(String((validateDebugInput({ action: "attach", host: "h" }) as { message: string }).message), /pid, or host and port/u);
  assert.match(String((validateDebugInput({ action: "set_breakpoint", file: "a.py" }) as { message: string }).message), /file and line, or function/u);
  assert.match(String((validateDebugInput({ action: "set_breakpoint", function: "f", file: "a.py" }) as { message: string }).message), /not both/u);
  assert.match(String((validateDebugInput({ action: "variables" }) as { message: string }).message), /variables_reference/u);
  assert.deepEqual(validateDebugInput({ action: "set_breakpoint", function: "main" }), { result: true });
  assert.deepEqual(validateDebugInput({ action: "sessions" }), { result: true });
});

test("timeouts: 30 s default, clamped 5–300 s, plus cleanup grace for the tool budget", () => {
  assert.equal(timeoutSecondsOf({}), 30);
  assert.equal(timeoutSecondsOf({ timeout: 1 }), 5);
  assert.equal(timeoutSecondsOf({ timeout: 900 }), 300);
  const entry = createDebugToolEntry(fakePort());
  assert.equal(resolveTimeoutMs(entry, { action: "continue" }, 120_000), 40_000);
  assert.equal(resolveTimeoutMs(entry, { action: "continue", timeout: 300 }, 120_000), 310_000);
});

test("the tool is registered only when a port is given", () => {
  const names = (debug?: DebugToolPort) => {
    const registered: string[] = [];
    registerBuiltInTools({ register: (entry) => registered.push(entry.metadata.name) }, debug ? { debug } : {});
    return registered;
  };
  assert.equal(names().includes(DEBUG_TOOL_NAME), false);
  assert.equal(names(fakePort()).includes(DEBUG_TOOL_NAME), true);
});

test("the permission service allows reads and debugger state, asks before running code, and honors an always-allow rule", () => {
  const entry = createDebugToolEntry(fakePort());
  const decide = (
    input: Record<string, unknown>,
    rules: PermissionRuleset | null = null,
    mode: "build" | "plan" | "yolo" = "build",
  ) =>
    new PermissionService().checkPermission(
      { toolName: DEBUG_TOOL_NAME, input, riskLevel: "high", mode },
      resolveRuntimePermissionCapability(entry, input, { workspaceRoot: ROOT, workingDirectory: ROOT }),
      rules,
      entry.resolvePermissionRulePolicy?.(input),
    );
  assert.equal(decide({ action: "stack_trace" }).decision, "allow");
  assert.equal(decide({ action: "variables", variables_reference: 5 }, undefined, "plan").decision, "allow");
  assert.equal(decide({ action: "terminate" }).decision, "allow");
  assert.equal(decide({ action: "set_breakpoint", file: "a.py", line: 3 }).decision, "allow");
  assert.equal(decide({ action: "launch", program: "a.py" }).decision, "ask");
  assert.equal(decide({ action: "evaluate", expression: "x" }).decision, "ask");
  assert.equal(decide({ action: "set_breakpoint", file: "a.py", line: 3, condition: "x > 1" }).decision, "ask");
  assert.equal(decide({ action: "continue" }, undefined, "plan").decision, "deny");
  assert.equal(decide({ action: "launch", program: "a.py" }, null, "yolo").decision, "allow");
  const alwaysAllowed: PermissionRuleset = { version: 1, allow: [{ toolName: DEBUG_TOOL_NAME }] };
  assert.equal(decide({ action: "step_over" }, alwaysAllowed).decision, "allow");
  assert.equal(decide({ action: "evaluate", expression: "x" }, alwaysAllowed).decision, "allow");
});

test("launch with file and line sets that breakpoint before starting", async () => {
  const port = fakePort();
  await run(port, { action: "launch", program: "app/cart.py", file: "app/cart.py", line: 12 });
  assert.deepEqual(port.calls.map((call) => (call as unknown[])[0]), ["setBreakpoint", "launch"]);
  assert.deepEqual((port.calls[0] as unknown[])[1], { path: `${ROOT}/app/cart.py`, line: 12 });
  const failing = fakePort({ setBreakpoint: async () => ({ status: "failed", code: "unsupported", message: "no conditions" }) });
  const result = await run(failing, { action: "launch", program: "app/cart.py", function: "main", condition: "x" });
  assert.deepEqual(result, { result: false, errorCode: 1, message: "no conditions" });
  assert.equal(failing.calls.length, 0);
});
