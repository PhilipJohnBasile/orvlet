// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/terminal-tools.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import {
  createTerminalId,
  terminalProgramFromId,
  terminalProgramName,
  type CollaborationMode,
  type ExecutionPort,
  type InteractiveTerminalOutput,
  type InteractiveTerminalPort,
  type InteractiveTerminalStartRequest,
  type ModelToolContract,
  type PermissionRuleset,
} from "@orvlet/contracts";
import { PermissionService } from "../src/permission/service.ts";
import { resolveRuntimePermissionCapability } from "../src/tool/executor/permission-capability.ts";
import { registerBuiltInTools } from "../src/tool/handlers/index.ts";
import {
  createTerminalToolEntries,
  formatTerminalModelContent,
  resolveTerminalWriteRulePolicy,
  writeData,
} from "../src/tool/handlers/terminal.ts";
import { selectPromptProfileTools } from "../src/tool/prompt-profile-tools.ts";
import type { ToolEntry, ToolExecutionContext } from "../src/tool/types.ts";

const [startEntry, writeEntry, readEntry, closeEntry, listEntry] = createTerminalToolEntries() as [
  ToolEntry,
  ToolEntry,
  ToolEntry,
  ToolEntry,
  ToolEntry,
];
const PYTHON_ID = createTerminalId("python3 -q", "0123456789abcdef");

function decide(
  entry: ToolEntry,
  input: Record<string, unknown>,
  projectRules: PermissionRuleset | null = null,
  mode: CollaborationMode = "build",
) {
  const service = new PermissionService();
  const capability = resolveRuntimePermissionCapability(entry, input, {
    workspaceRoot: "/work",
    workingDirectory: "/work",
  });
  const context = { workspaceRoot: "/work", workingDirectory: "/work" };
  return service.checkPermission(
    { toolName: entry.metadata.name, input, riskLevel: entry.metadata.riskLevel ?? "high", mode },
    capability,
    projectRules,
    entry.resolvePermissionRulePolicy?.(input, context),
  );
}

test("terminal ids carry the program name", () => {
  assert.equal(terminalProgramName("FOO=1 /usr/bin/python3 -q"), "python3");
  assert.equal(terminalProgramName("  npm init"), "npm");
  assert.equal(terminalProgramName("$(evil)"), "evil");
  assert.equal(terminalProgramName(""), "shell");
  assert.match(PYTHON_ID, /^term_python3_0123456789ab$/u);
  assert.equal(terminalProgramFromId(PYTHON_ID), "python3");
  assert.equal(terminalProgramFromId("term_x"), undefined);
});

test("writes are converted to terminal bytes", () => {
  assert.equal(writeData({ input: "print(1)" }), "print(1)\r");
  assert.equal(writeData({ input: "a\nb", submit: false }), "a\rb");
  assert.equal(writeData({ key: "ctrl-c" }), "\u0003");
  assert.equal(writeData({ input: "" }), "\r");
});

test("every write asks; a rule for the program allows it; Full access allows it", () => {
  const input = { terminal_id: PYTHON_ID, input: "print(1)" };
  assert.equal(decide(writeEntry, input).decision, "ask");
  assert.equal(decide(writeEntry, input).decision, "ask", "a second write asks again");
  const rules: PermissionRuleset = { version: 1, allow: [{ toolName: "TerminalWrite", ruleContent: "python3" }] };
  assert.equal(decide(writeEntry, input, rules).decision, "allow");
  const nodeInput = { terminal_id: createTerminalId("node", "fedcba9876543210"), input: "1" };
  assert.equal(decide(writeEntry, nodeInput, rules).decision, "ask", "another program still asks");
  const deny: PermissionRuleset = { version: 1, deny: [{ toolName: "TerminalWrite", ruleContent: "*" }] };
  assert.equal(decide(writeEntry, input, deny).decision, "deny");
  assert.equal(decide(writeEntry, input, null, "yolo").decision, "allow");
  assert.equal(decide(writeEntry, input, null, "plan").decision === "allow", false);
  const policy = resolveTerminalWriteRulePolicy(input);
  assert.deepEqual(policy.suggestedPermissionUpdates, [
    { type: "addRules", behavior: "allow", rules: [{ toolName: "TerminalWrite", ruleContent: "python3" }] },
  ]);
});

test("starting a terminal follows the project's Bash rules", () => {
  const input = { command: "npm init" };
  assert.equal(decide(startEntry, input).decision, "ask");
  const allow: PermissionRuleset = { version: 1, allow: [{ toolName: "Bash", ruleContent: "npm init:*" }] };
  assert.equal(decide(startEntry, input, allow).decision, "allow");
  const deny: PermissionRuleset = { version: 1, deny: [{ toolName: "Bash", ruleContent: "npm:*" }] };
  assert.equal(decide(startEntry, input, deny).decision, "deny");
  // Read-only commands get no fast path in a terminal.
  assert.equal(decide(startEntry, { command: "ls" }).decision, "ask");
});

test("read and close never ask", () => {
  assert.equal(decide(readEntry, { terminal_id: PYTHON_ID }).decision, "allow");
  assert.equal(decide(closeEntry, { terminal_id: PYTHON_ID }).decision, "allow");
});

function fakePort(result: Partial<InteractiveTerminalOutput>) {
  const calls: { method: string; args: unknown[] }[] = [];
  const base: InteractiveTerminalOutput = {
    terminalId: PYTHON_ID,
    status: "running",
    output: ">>> ",
    omittedBytes: 0,
    droppedBytes: 0,
    timedOut: false,
    startedAt: new Date(),
    command: "python3 -q",
    outputPath: "/tmp/term.log",
    ...result,
  };
  const port: ExecutionPort & InteractiveTerminalPort = {
    run: async () => {
      throw new Error("not used");
    },
    startTerminal: async (request: InteractiveTerminalStartRequest, wait) => {
      calls.push({ method: "start", args: [request, wait] });
      return base;
    },
    writeTerminal: async (...args) => {
      calls.push({ method: "write", args });
      return base;
    },
    readTerminal: async (...args) => {
      calls.push({ method: "read", args });
      return base;
    },
    closeTerminal: async (...args) => {
      calls.push({ method: "close", args });
      return { ...base, status: "stopped", signal: "SIGTERM" };
    },
    stopInteractiveTerminals: async () => 0,
  };
  return { port, calls };
}

function context(port: ExecutionPort): ToolExecutionContext {
  return {
    toolCallId: "call-1",
    traceId: "trace" as never,
    abortSignal: new AbortController().signal,
    executionPort: port,
    workingDirectory: "/tmp",
    workspaceRoot: "/tmp",
    sessionId: "session-1" as never,
  };
}

test("a running TerminalStart result is a background task launch", async () => {
  const { port, calls } = fakePort({});
  const output = (await startEntry.handler({ command: "python3 -q", wait_for: ">>> $" }, context(port))) as Record<
    string,
    unknown
  >;
  assert.equal(output.status, "backgrounded");
  assert.equal(output.backgroundTaskId, PYTHON_ID);
  assert.equal(output.programStatus, "running");
  const [request, wait] = calls[0]!.args as [InteractiveTerminalStartRequest, { waitFor?: string; timeoutMs: number }];
  assert.equal(request.cwd, "/tmp");
  assert.equal(request.cols, 120);
  assert.equal(wait.waitFor, ">>> $");
  assert.equal(wait.timeoutMs, 5000);
  assert.match(formatTerminalModelContent(output), /running\.\n>>> $/u);

  const exited = fakePort({ status: "exited", exitCode: 0 });
  const done = (await startEntry.handler({ command: "true" }, context(exited.port))) as Record<string, unknown>;
  assert.equal(done.status, "exited");
  assert.equal(done.backgroundTaskId, undefined);
});

test("write, read and close pass the session and wait", async () => {
  const { port, calls } = fakePort({});
  await writeEntry.handler({ terminal_id: PYTHON_ID, input: "1+1", timeout_ms: "900" }, context(port));
  assert.deepEqual(calls[0]!.args.slice(0, 3), [PYTHON_ID, "session-1", "1+1\r"]);
  assert.equal((calls[0]!.args[3] as { timeoutMs: number }).timeoutMs, 900);
  await readEntry.handler({ terminal_id: PYTHON_ID }, context(port));
  const closed = (await closeEntry.handler({ terminal_id: PYTHON_ID }, context(port))) as Record<string, unknown>;
  assert.match(formatTerminalModelContent(closed), /stopped \(SIGTERM\)/u);
  const invalid = writeEntry.validateInput?.({ terminal_id: PYTHON_ID, input: "x", wait_for: "(" }, {} as never);
  assert.equal(invalid?.result, false);
  const missing = writeEntry.validateInput?.({ terminal_id: PYTHON_ID }, {} as never);
  assert.equal(missing?.result, false);
});

test("registered only when asked, and left out of the compact profile", () => {
  const names: string[] = [];
  registerBuiltInTools({ register: (entry) => names.push(entry.metadata.name) }, { includeInteractiveTerminals: true });
  for (const name of ["TerminalStart", "TerminalWrite", "TerminalRead", "TerminalClose", "TerminalList"]) {
    assert.ok(names.includes(name), name);
  }
  const without: string[] = [];
  registerBuiltInTools({ register: (entry) => without.push(entry.metadata.name) }, {});
  assert.equal(without.includes("TerminalStart"), false);
  const tools = names.map((name) => ({ name, description: "", inputSchema: {} }) as ModelToolContract);
  const compact = selectPromptProfileTools(tools, { profile: "compact", planEnabled: false }).map((tool) => tool.name);
  assert.equal(compact.some((name) => name.startsWith("Terminal")), false);
});

test("the task's Stop also stops its interactive terminals", async () => {
  const { stopActiveForegroundExecution } = await import("../src/runtime/methods/runtime-command-queue.ts");
  const stopped: string[] = [];
  const { port } = fakePort({});
  port.stopInteractiveTerminals = async (sessionId: string) => {
    stopped.push(sessionId);
    return 1;
  };
  const controller = new AbortController();
  const runtime = {
    activeForegroundExecution: { controller, foregroundExecutionId: "fg-1" },
    executionPort: port,
    sessionId: "session-9",
  };
  const result = stopActiveForegroundExecution.call(runtime as never, { expectedForegroundExecutionId: "fg-1" });
  assert.equal(result.kind, "stopped");
  assert.equal(controller.signal.aborted, true);
  assert.deepEqual(stopped, ["session-9"]);
  // A mismatched Stop changes nothing.
  const idle = stopActiveForegroundExecution.call(
    { ...runtime, activeForegroundExecution: { controller: new AbortController(), foregroundExecutionId: "fg-2" } } as never,
    { expectedForegroundExecutionId: "fg-1" },
  );
  assert.equal(idle.kind, "mismatch");
  assert.deepEqual(stopped, ["session-9"]);
});

// Row 2841: TerminalList shows the agent the terminals it started (state and command, no output) so it can close them.
test("TerminalList lists the session's terminals, formats them for the model and is read-only", async () => {
  const { port } = fakePort({});
  (port as InteractiveTerminalPort).listTerminals = (sessionId: string) => {
    assert.equal(sessionId, "session-1");
    return [
      { terminalId: PYTHON_ID, status: "running", command: "python3 -q", startedAt: new Date("2026-11-01T08:00:00Z"), pid: 4242 },
      { terminalId: createTerminalId("npm run dev", "fedcba9876543210"), status: "stopped", command: "npm run dev", startedAt: new Date("2026-11-01T08:05:00Z"), signal: "SIGTERM" },
      { terminalId: createTerminalId("make test", "0011223344556677"), status: "exited", command: "make test", startedAt: new Date("2026-11-01T08:10:00Z"), exitCode: 2 },
    ];
  };
  const result = (await listEntry.handler({}, context(port))) as { terminals: { terminalId: string; status: string; startedAt: string; pid?: number }[] };
  assert.equal(result.terminals.length, 3);
  assert.equal(result.terminals[0]!.startedAt, "2026-11-01T08:00:00.000Z");
  const text = listEntry.formatModelContent?.(result) ?? "";
  assert.match(text, /3 terminals in this session/u);
  assert.match(text, /running; started 2026-11-01T08:00:00.000Z; command: python3 -q/u);
  assert.match(text, /stopped \(SIGTERM\)/u);
  assert.match(text, /exited with code 2/u);
  assert.equal(listEntry.metadata.readOnly, true);
  assert.equal(listEntry.metadata.needsApproval, false);
  assert.equal(listEntry.runtimeInputSchema?.safeParse({ extra: 1 }).success, false, "no input is accepted");
  // A port without listing, or no terminals, reads as an empty list.
  delete (port as InteractiveTerminalPort).listTerminals;
  const empty = (await listEntry.handler({}, context(port))) as { terminals: unknown[] };
  assert.deepEqual(empty.terminals, []);
  assert.equal(listEntry.formatModelContent?.(empty), "No terminals are open in this session.");
});

// Row 2905: a failed run ends the task's interactive terminals; a Stop already did, and a port without terminals is left alone.
test("a failed run stops the session's interactive terminals, once, and never for a user Stop", async () => {
  const { stopTerminalsAfterFailedRun } = await import("../src/runtime/methods/foreground-command-lifecycle.ts");
  const stopped: string[] = [];
  const { port } = fakePort({});
  port.stopInteractiveTerminals = async (sessionId: string) => {
    stopped.push(sessionId);
    return 2;
  };
  const runtime = { executionPort: port, sessionId: "session-fail", logger: { info() {}, warn() {} } };
  const running = { controller: new AbortController(), foregroundExecutionId: "fg-1" };
  assert.equal(stopTerminalsAfterFailedRun(runtime as never, running as never), true);
  assert.deepEqual(stopped, ["session-fail"]);
  const stoppedByUser = { controller: new AbortController(), foregroundExecutionId: "fg-2" };
  stoppedByUser.controller.abort(new Error("stopped"));
  assert.equal(stopTerminalsAfterFailedRun(runtime as never, stoppedByUser as never), false, "a Stop already ended them");
  assert.deepEqual(stopped, ["session-fail"]);
  assert.equal(stopTerminalsAfterFailedRun({ executionPort: {}, sessionId: "s" } as never, running as never), false, "no terminal support, nothing to stop");
});
