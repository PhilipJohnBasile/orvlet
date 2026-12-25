// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/debugToolResult.test.ts
// The Debug tool card reads the result text laid out in specs/debugging.md "Result text".
import assert from "node:assert/strict";
import test from "node:test";
import enUS from "../src/i18n/locales/en-US.js";
import { describeDebugInput, parseDebugToolResult } from "../src/lib/debugToolResult.js";
import { describePermissionRequest, formatPermissionSummary, formatPermissionTitle } from "../src/lib/permissionPresentation.js";

const format = (descriptor: { id: string }, values?: Record<string, string | number>) => {
  const template = enUS[descriptor.id];
  assert.ok(template, `missing message ${descriptor.id}`);
  return template.replace(/\{(\w+)\}/gu, (_, key: string) => String(values?.[key] ?? `{${key}}`));
};

test("a stop result parses into header, stack, variables and output", () => {
  const result = parseDebugToolResult(
    [
      "Session 1 (debugpy): stopped (breakpoint) at app/cart.py:12 in total_price",
      "Stack:",
      "  #7 total_price  app/cart.py:12",
      "  #8 <module>  app/cart.py:30",
      "Locals:",
      "  items (list) = [3, 4] [ref 5]",
      "  total (int) = 7",
      "  a == b (bool) = False",
      "Output:",
      "  loading cart",
      "  ",
    ].join("\n"),
  );
  assert.deepEqual(result.header, {
    sessionId: "1",
    adapter: "debugpy",
    state: "stopped",
    reason: "breakpoint",
    path: "app/cart.py",
    line: 12,
    frame: "total_price",
  });
  assert.deepEqual(result.sections[0], {
    kind: "stack",
    title: "Stack",
    frames: [
      { id: "7", name: "total_price", location: "app/cart.py:12" },
      { id: "8", name: "<module>", location: "app/cart.py:30" },
    ],
  });
  assert.deepEqual(result.sections[1], {
    kind: "variables",
    title: "Locals",
    variables: [
      { name: "items", type: "list", value: "[3, 4]", reference: 5 },
      { name: "total", type: "int", value: "7" },
      { name: "a == b", type: "bool", value: "False" },
    ],
  });
  assert.deepEqual(result.sections[2], { kind: "text", title: "Output", lines: ["loading cart", ""] });
  assert.deepEqual(result.notes, []);
});

test("still-running, terminated and unexpected text are kept, not dropped", () => {
  const running = parseDebugToolResult(
    "Session 2 (lldb-dap): running\nThe program is still running after 30 s. Use pause to stop it.",
  );
  assert.equal(running.header?.state, "running");
  assert.deepEqual(running.notes, ["The program is still running after 30 s. Use pause to stop it."]);
  const ended = parseDebugToolResult("Session 1 (debugpy): terminated (exit code 3)\nEnded:\n  The debug adapter exited with code 3");
  assert.equal(ended.header?.exitCode, 3);
  assert.equal(ended.header?.reason, undefined);
  assert.deepEqual(ended.sections, [{ kind: "text", title: "Ended", lines: ["The debug adapter exited with code 3"] }]);
  const plain = parseDebugToolResult("No debug sessions.");
  assert.equal(plain.header, undefined);
  assert.deepEqual(plain.notes, ["No debug sessions."]);
  const breakpoints = parseDebugToolResult("Breakpoints:\n  app.py:4 — verified");
  assert.equal(breakpoints.sections[0]?.kind, "text");
});

test("card summary subjects come from the tool input", () => {
  assert.deepEqual(describeDebugInput({ action: "launch", program: "/w/app/cart.py", args: ["--fast"] }), {
    action: "launch",
    subject: "cart.py --fast",
  });
  assert.deepEqual(describeDebugInput({ action: "set_breakpoint", file: "/w/app/cart.py", line: 12 }), {
    action: "set_breakpoint",
    subject: "cart.py:12",
  });
  assert.deepEqual(describeDebugInput({ action: "attach", host: "127.0.0.1", port: 5678 }), {
    action: "attach",
    subject: "127.0.0.1:5678",
  });
  assert.deepEqual(describeDebugInput({ action: "evaluate", expression: "total * 2" }), { action: "evaluate", subject: "total * 2" });
  for (const action of ["launch", "attach", "set_breakpoint", "remove_breakpoint", "continue", "step_over", "step_in", "step_out", "pause", "stack_trace", "threads", "scopes", "variables", "evaluate", "output", "terminate", "sessions", "debug"]) {
    assert.ok(enUS[`chat.toolCall.debug.action.${action}`], action);
  }
});

test("Debug approvals read as plain English with the exact subject", () => {
  const launch = describePermissionRequest({ toolName: "Debug", input: { action: "launch", program: "app/cart.py", args: ["--fast"] } });
  assert.equal(launch.category, "debug");
  assert.equal(formatPermissionTitle(launch, format), "Allow Orvlet to debug a program?");
  assert.equal(formatPermissionSummary(launch, format), "Start a program in the debugger: app/cart.py --fast");
  assert.match(format(launch.risk), /runs the program with your permissions/u);
  const evaluate = describePermissionRequest({ toolName: "Debug", input: { action: "evaluate", expression: "os.remove('x')" } });
  assert.equal(formatPermissionSummary(evaluate, format), "Evaluate an expression in the debugged program: os.remove('x')");
  const conditional = describePermissionRequest({ toolName: "Debug", input: { action: "set_breakpoint", file: "a.py", line: 3, condition: "x > 2" } });
  assert.deepEqual(conditional.targets.map((item) => item.value), ["x > 2", "a.py:3"]);
  const attach = describePermissionRequest({ toolName: "Debug", input: { action: "attach", pid: 4242 } });
  assert.equal(formatPermissionSummary(attach, format), "Attach the debugger to a running process: 4242");
  const step = describePermissionRequest({ toolName: "Debug", input: { action: "step_over" } });
  assert.equal(formatPermissionSummary(step, format), "Step through the debugged program");
});
