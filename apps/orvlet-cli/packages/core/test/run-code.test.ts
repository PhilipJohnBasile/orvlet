// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/run-code.test.ts
// RunCode (specs/programmatic-tool-calling.md): a contained program calls the session's offered
// tools through a generated SDK; every call goes through the real executor (offered-tool gate,
// hooks, permissions), the program's own time is bounded, Stop kills its process, and the
// program cannot reach Node APIs.
import assert from "node:assert/strict";
import test from "node:test";
import type {
  CollaborationMode,
  PermissionBrokerRequest,
  SessionEvent,
  SessionId,
} from "@orvlet/contracts";
import { SessionEventType } from "@orvlet/contracts";
import { PermissionService } from "../src/permission/service.ts";
import { ToolExecutorImpl } from "../src/tool/executor/impl.ts";
import { createToolRegistry } from "../src/tool/registry.ts";
import type { ToolEntry, ToolExecutionResult } from "../src/tool/types.ts";
import {
  compileProgram,
  createRunCodeToolEntry,
  endAllRunCodeKernels,
  endRunCodeKernelsForSession,
  type RunCodeOutput,
} from "../src/tool/handlers/run-code.ts";
import {
  describeProgramTool,
  generateProgramToolSdk,
  selectProgramTools,
} from "../src/tool/run-code/program-tools.ts";
import { PROGRAM_WAIT_ALLOWANCE_MS, runProgram, type RunProgramOptions } from "../src/tool/run-code/program-runner.ts";

const FILES: Record<string, string> = {
  "/work/src/a.ts": "export const alpha = 1; // TODO: rename\n",
  "/work/src/b.ts": "export const beta = 2;\n// TODO: remove\n// TODO: test\n",
  "/work/src/c.ts": "export const gamma = 3;\n",
};

function tool(
  name: string,
  handler: (input: Record<string, unknown>) => Promise<unknown> | unknown,
  options: {
    needsApproval?: boolean;
    metadata?: Record<string, unknown>;
    inputSchema?: Record<string, unknown>;
    format?: (output: unknown) => string;
  } = {},
): ToolEntry {
  const needsApproval = options.needsApproval === true;
  return {
    capability: `Test ${name}`,
    metadata: {
      name,
      description: `Test ${name} tool. Second sentence.`,
      readOnly: !needsApproval,
      destructive: false,
      concurrentSafe: true,
      sideEffectScope: needsApproval ? "workspace" : "none",
      riskLevel: needsApproval ? "medium" : "low",
      needsApproval,
      ...options.metadata,
    },
    inputSchema: options.inputSchema ?? { type: "object", properties: {}, additionalProperties: true },
    outputSchema: {},
    permission: {
      permission: needsApproval ? "write" : "read",
      reason: "test",
      riskLevel: needsApproval ? "medium" : "low",
      sideEffectScope: needsApproval ? "workspace" : "none",
      needsApproval,
      patternSources: ["toolName"],
      denyPriority: "beforeAsk",
    },
    resultBudget: { maxInlineBytes: 100_000, maxModelBytes: 100_000, strategy: "truncate" },
    timeout: { defaultMs: 30_000, allowCallOverride: false },
    cancellation: { supported: true, cleanup: "none", userVisibleMessage: "cancelled" },
    trace: { required: true, propagateToAdapters: false, recordInput: "none", recordOutput: "none" },
    handler: async (input) => handler(input as Record<string, unknown>),
    formatModelContent: options.format ?? ((output) => (typeof output === "string" ? output : JSON.stringify(output))),
  } as unknown as ToolEntry;
}

const grepTool = tool(
  "Grep",
  (input) => {
    const pattern = new RegExp(String(input.pattern));
    return Object.entries(FILES)
      .filter(([, content]) => pattern.test(content))
      .map(([path]) => path)
      .join("\n");
  },
  {
    inputSchema: {
      type: "object",
      properties: {
        pattern: { type: "string", description: "The regular expression to search for. Long text." },
        output_mode: { type: "string", enum: ["content", "files_with_matches", "count"] },
        head_limit: { type: "number" },
      },
      required: ["pattern"],
      additionalProperties: false,
    },
  },
);

const readTool = tool(
  "Read",
  (input) => {
    const content = FILES[String(input.file_path)];
    if (content === undefined) throw new Error(`File does not exist: ${String(input.file_path)}`);
    return content;
  },
  {
    inputSchema: {
      type: "object",
      properties: { file_path: { type: "string" }, offset: { type: "integer" } },
      required: ["file_path"],
      additionalProperties: false,
    },
  },
);

function harness(
  options: {
    mode?: CollaborationMode;
    decision?: "allow" | "deny";
    extraTools?: ToolEntry[];
    run?: (options: RunProgramOptions) => ReturnType<typeof runProgram>;
    sessionId?: string;
    modelsClassifyBackend?: import("../src/tool/context-support-types.ts").ModelsClassifyPort;
  } = {},
) {
  const events: SessionEvent[] = [];
  const requests: PermissionBrokerRequest[] = [];
  const hookCalls: Array<{ event: string; tool: string }> = [];
  const registry = createToolRegistry();
  registry.register(grepTool);
  registry.register(readTool);
  for (const extra of options.extraTools ?? []) registry.register(extra);
  registry.register(createRunCodeToolEntry(options.run ? { run: options.run } : {}));
  const executor = new ToolExecutorImpl({
    registry,
    permissionService: new PermissionService(),
    permissionBroker: {
      requestPermission: async (request) => {
        requests.push(request);
        return options.decision === "deny"
          ? { decision: "deny", reason: "The user said no" }
          : { decision: "allow", reason: "Approved once" };
      },
    },
    emitEvent: async (event) => {
      events.push(event);
    },
    hookRunner: {
      run: async (input) => {
        hookCalls.push({
          event: String(input.hookEventName),
          tool: String((input as { toolName?: unknown }).toolName ?? ""),
        });
        return { additionalContexts: [] };
      },
    },
    sessionId: (options.sessionId ?? "session") as SessionId,
    workingDirectory: "/work",
    workspaceRoot: "/work",
    mode: options.mode ?? "build",
    ...(options.modelsClassifyBackend ? { modelsClassifyBackend: options.modelsClassifyBackend } : {}),
  });
  return {
    events,
    requests,
    hookCalls,
    run: (
      code: string,
      offered: Iterable<string> = ["RunCode", "Grep", "Read"],
      extra: { signal?: AbortSignal; timeout_ms?: number; kernel?: string; reset_kernel?: boolean; id?: string } = {},
    ): Promise<ToolExecutionResult> =>
      executor.execute(
        {
          id: extra.id ?? "call_1",
          name: "RunCode",
          input: {
            code,
            ...(extra.timeout_ms ? { timeout_ms: extra.timeout_ms } : {}),
            ...(extra.kernel ? { kernel: extra.kernel } : {}),
            ...(extra.reset_kernel ? { reset_kernel: true } : {}),
          },
        },
        { offeredToolNames: new Set(offered), ...(extra.signal ? { signal: extra.signal } : {}) },
      ),
  };
}

function text(result: ToolExecutionResult): string {
  if (result.success) return (result.output as RunCodeOutput).text;
  return String(result.modelContent ?? result.error?.message);
}

test("the SDK declaration is generated from the tools' input schemas", () => {
  const [grep] = selectProgramTools(["Grep"], (name) => (name === "Grep" ? grepTool : undefined));
  const declaration = describeProgramTool(grep!);
  assert.equal(
    declaration,
    [
      "/** Test Grep tool. */",
      "Grep(input: {",
      "  /** The regular expression to search for. */",
      "  pattern: string;",
      '  output_mode?: "content" | "files_with_matches" | "count";',
      "  head_limit?: number;",
      "}): Promise<string>;",
    ].join("\n"),
  );
  const sdk = generateProgramToolSdk([grep!]);
  assert.match(sdk, /^declare const tools: \{/u);
  assert.match(sdk, /\$describe\(name\?: string\): string;/u);
  assert.match(sdk, /declare function print/u);
});

test("programs never get RunCode, subagents, questions or hidden tools; browser and Computer Use are allowed", () => {
  const entries = new Map<string, ToolEntry>();
  for (const name of ["Read", "Agent", "AskUserQuestion", "ExitPlanMode", "ToolSearch", "computer_use_click", "mcp__docs__search", "mcp__node_repl__js"]) {
    entries.set(name, tool(name, () => ""));
  }
  entries.set("Hidden", tool("Hidden", () => "", { metadata: { providerVisible: false } }));
  entries.set("Ender", tool("Ender", () => "", { metadata: { stopTurnOnSuccess: true } }));
  entries.set("RunCode", createRunCodeToolEntry());
  const selected = selectProgramTools([...entries.keys()], (name) => entries.get(name)).map((t) => t.name);
  assert.deepEqual(selected, ["computer_use_click", "mcp__docs__search", "mcp__node_repl__js", "Read"]);
});

test("TypeScript programs are compiled; syntax errors name the program line", () => {
  const compiled = compileProgram("const n: number = 2;\ninterface X { a: string }\nreturn n * 2;");
  assert.equal(compiled.ok, true);
  const broken = compileProgram("const a = 1;\nconst = 2;");
  assert.equal(broken.ok, false);
  assert.match(broken.ok ? "" : broken.message, /Line 2:/u);
  const imports = compileProgram('import fs from "node:fs";\nreturn 1;');
  assert.equal(imports.ok, false);
});

test("a program greps, reads the matches through the executor and returns only its summary", async () => {
  const h = harness();
  const result = await h.run(`
    const files = (await tools.Grep({ pattern: "TODO" })).split("\\n").filter(Boolean);
    const counts: Record<string, number> = {};
    for (const file of files) {
      const content = await tools.Read({ file_path: file });
      counts[file] = content.split("TODO").length - 1;
    }
    print("checked", files.length, "files");
    return counts;
  `);
  assert.equal(result.success, true, text(result));
  const output = result.output as RunCodeOutput;
  assert.match(output.text, /checked 2 files/u);
  assert.match(output.text, /"\/work\/src\/b\.ts": 2/u);
  assert.doesNotMatch(output.text, /export const/u, "intermediate file contents stay out of the result");
  assert.match(output.text, /Tool calls: Grep ×1, Read ×2/u);
  assert.deepEqual(
    output.toolCalls.map((call) => call.tool),
    ["Grep", "Read", "Read"],
  );
  // Nested calls are ordinary executor calls with their own ids and hooks.
  const started = h.events
    .filter((event) => event.type === SessionEventType.ToolCallStarted)
    .map((event) => (event.payload as { toolCallId: string }).toolCallId);
  assert.deepEqual(started, ["call_1", "call_1:1", "call_1:2", "call_1:3"]);
  assert.deepEqual(
    h.hookCalls.filter((call) => call.event === "PreToolUse").map((call) => call.tool),
    ["RunCode", "Grep", "Read", "Read"],
  );
});

test("a program can only call the tools offered for its step", async () => {
  const writes: unknown[] = [];
  const writeTool = tool("Write", (input) => {
    writes.push(input);
    return "written";
  }, { needsApproval: true });
  const h = harness({ extraTools: [writeTool] });
  const result = await h.run(
    `
    print(JSON.stringify(tools.$names));
    try { await tools.Write({ file_path: "/work/x", content: "y" }); } catch (error) { print(error.message); }
    return "done";
  `,
    ["RunCode", "Read"],
  );
  assert.equal(result.success, true, text(result));
  assert.match(text(result), /\["Read"\]/u);
  assert.match(text(result), /Tool Write is not available to this program/u);
  assert.equal(writes.length, 0);

  // Even a runner that asks for an unoffered tool directly is refused by the executor's gate.
  const direct = harness({
    extraTools: [writeTool],
    run: async (options) => {
      const call = await options.callTool("Write", { file_path: "/work/x" }, options.signal);
      return { status: "completed", output: [call.text], droppedChars: 0, calls: [call] };
    },
  });
  const refused = await direct.run("return 1;", ["RunCode", "Read"]);
  assert.equal(refused.success, true);
  assert.match(text(refused), /Tool Write is not available in this session/u);
  assert.equal(writes.length, 0);
  assert.equal(direct.requests.length, 0, "an unoffered tool never asks");
});

test("a denied nested call rejects with ToolError inside the program", async () => {
  const writeTool = tool("Write", () => "written", { needsApproval: true });
  const h = harness({ extraTools: [writeTool], decision: "deny" });
  const result = await h.run(
    `
    try {
      await tools.Write({ file_path: "/work/x", content: "y" });
      return "wrote";
    } catch (error) {
      return error.name + " from " + error.tool;
    }
  `,
    ["RunCode", "Read", "Write"],
  );
  assert.equal(result.success, true, text(result));
  assert.match(text(result), /ToolError from Write/u);
  assert.equal(h.requests.length, 1, "the nested call asked like a direct call");
  assert.equal(h.requests[0]!.toolName, "Write");
  assert.match(text(result), /Tool calls: Write ×1 \(1 failed\)/u);
});

test("a program can drive the browser and computer-use tools with approvals and shows every call", async () => {
  const browserTool = tool("Browser", () => "browser-ran", { needsApproval: false });
  const computerTool = tool("computer_use_click", () => "clicked", { needsApproval: false });
  const h = harness({ extraTools: [browserTool, computerTool], decision: "allow" });
  const result = await h.run(
    `
    const browser = await tools.Browser({});
    const click = await tools.computer_use_click({ x: 10, y: 20 });
    return browser + " / " + click;
  `,
    ["RunCode", "Read", "Browser", "computer_use_click"],
  );
  assert.equal(result.success, true, text(result));
  assert.match(text(result), /browser-ran \/ clicked/u);
  assert.match(text(result), /Tool calls: .*Browser.*computer_use_click/u);
});

test("the program cannot reach Node APIs or generate code from strings", async () => {
  const h = harness();
  const result = await h.run(`
    const kinds = [typeof process, typeof require, typeof fetch, typeof setTimeout, typeof Buffer, typeof globalThis.__rc_program].join(",");
    let fn = "allowed";
    try { Function("return 1")(); } catch (error) { fn = error.name; }
    let escape = "allowed";
    try { this.constructor.constructor("return process")(); } catch (error) { escape = error.name; }
    let viaTools = "allowed";
    try { tools.Read.constructor("return process")(); } catch (error) { viaTools = error.name; }
    let dynamicImport = "allowed";
    try { await import("node:fs"); } catch (error) { dynamicImport = "blocked"; }
    return [kinds, fn, escape, viaTools, dynamicImport].join(" | ");
  `);
  assert.equal(result.success, true, text(result));
  assert.match(
    text(result),
    /undefined,undefined,undefined,undefined,undefined,undefined \| EvalError \| (EvalError|TypeError) \| EvalError \| blocked/u,
  );
});

test("TypeScript runs and runtime errors report the program line and prior output", async () => {
  const h = harness();
  const typed = await h.run("const n: number = 21;\nreturn n * 2;");
  assert.equal(typed.success, true, text(typed));
  assert.match(text(typed), /^42\n/u);

  const failing = await h.run('print("before");\nconst x: any = undefined;\nx.boom();');
  assert.equal(failing.success, false);
  assert.match(text(failing), /The program failed: TypeError/u);
  assert.match(text(failing), /\(line 3\)/u);
  assert.match(text(failing), /before/u);
});

test("the time limit counts only the program's own running time", async () => {
  const slow = tool("Slow", async () => {
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    return "slow result";
  });
  const h = harness({ extraTools: [slow] });
  const waited = await h.run("return await tools.Slow({});", ["RunCode", "Slow"], { timeout_ms: 1_000 });
  assert.equal(waited.success, true, text(waited));
  assert.match(text(waited), /slow result/u);

  const startedAt = Date.now();
  const spinning = await h.run('print("spinning");\nwhile (true) {}', ["RunCode"], { timeout_ms: 1_000 });
  assert.equal(spinning.success, false);
  assert.match(text(spinning), /ran longer than 1000 ms|timed out/iu);
  assert.ok(Date.now() - startedAt < 10_000);
});

test("Stop kills the program's process and cancels the call", async () => {
  let pid: number | undefined;
  const h = harness({
    run: (options) => runProgram({ ...options, onSpawn: (value) => (pid = value) }),
  });
  const controller = new AbortController();
  const pending = h.run("for (;;) { await null; }", ["RunCode"], { signal: controller.signal, timeout_ms: 60_000 });
  await new Promise((resolve) => setTimeout(resolve, 800));
  controller.abort();
  const result = await pending;
  assert.equal(result.success, false);
  assert.match(String(result.error?.type), /cancel/iu);
  assert.ok(pid !== undefined);
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.throws(() => process.kill(pid!, 0), /ESRCH/u, "the program process is gone");
});

test("long output is shortened for the model", async () => {
  const h = harness();
  const result = await h.run('for (let i = 0; i < 2000; i++) print("line " + i + " " + "x".repeat(40));');
  assert.equal(result.success, true, text(result));
  const output = result.output as RunCodeOutput;
  assert.equal(output.truncated, true);
  assert.ok(output.text.length < 31_000);
  assert.match(output.text, /characters of program output omitted/u);
  assert.match(output.text, /line 1999/u);
});

test("a program that replaces the built-ins its output count uses still cannot exceed 1 MB of kept output", async () => {
  const outcome = await runProgram({
    code: `async function () {
      const realStringify = JSON.stringify;
      const big = realStringify({ kind: "log", text: "x".repeat(400_000) });
      JSON.stringify = function (value) { return value && value.kind === "log" ? big : realStringify.apply(null, arguments); };
      for (let round = 0; round < 3; round += 1) {
        for (let i = 0; i < 10; i += 1) print("a");
        await tools.Echo({});
      }
      return "done";
    }`,
    tools: [{ name: "Echo", inputSchema: { type: "object" } }],
    declarations: {},
    timeoutMs: 10_000,
    signal: new AbortController().signal,
    callTool: async () => ({ ok: true, toolName: "Echo", text: "echo", durationMs: 1 }),
  });
  const kept = outcome.output.reduce((total, line) => total + line.length + 1, 0);
  assert.ok(kept <= 1_048_576, `kept ${kept} characters`);
  assert.ok(outcome.droppedChars > 0, "the dropped output is reported");
});

test("a program that computes while a tool call waits is ended by the wall-clock limit", async () => {
  const startedAt = Date.now();
  let hung: ReturnType<typeof setTimeout> | undefined;
  const outcome = await Promise.race([
    runProgram({
      // The call never answers (as an approval left open); the program keeps computing meanwhile.
      code: `async function () {
        const pending = tools.Wait({});
        for (;;) {
          try { await tools.Ready({}); } catch {}
        }
        return await pending;
      }`,
      tools: [
        { name: "Wait", inputSchema: { type: "object" } },
        { name: "Ready", inputSchema: { type: "object" } },
      ],
      declarations: {},
      timeoutMs: 1_000,
      wallClockMs: 1_500,
      signal: new AbortController().signal,
      callTool: (name, _input, signal) =>
        name === "Ready"
          ? Promise.resolve({ ok: true, toolName: "Ready", text: "ready", durationMs: 0 })
          : new Promise((resolve) =>
              signal.addEventListener(
                "abort",
                () => resolve({ ok: false, toolName: "Wait", text: "stopped", durationMs: 0 }),
                { once: true },
              ),
            ),
    }),
    new Promise<"hung">((resolve) => (hung = setTimeout(() => resolve("hung"), 8_000))),
  ]);
  clearTimeout(hung);
  assert.notEqual(outcome, "hung", "the program must not run on while its call waits");
  if (outcome === "hung") return;
  assert.equal(outcome.status, "timed_out");
  assert.match(String(outcome.error?.message), /ran longer than 1500 ms in total, including \d+ ms of waiting for tool calls/u);
  assert.ok(Date.now() - startedAt < 8_000);
});

test("the default wall-clock limit is the program's own limit plus the waiting allowance", () => {
  assert.equal(PROGRAM_WAIT_ALLOWANCE_MS, 600_000);
});

test("a kernel keeps globalThis state between calls; each cell's tool calls go through the executor", async () => {
  const h = harness();
  try {
    const first = await h.run(
      `globalThis.files = (await tools.Grep({ pattern: "TODO" })).split("\\n").filter(Boolean); return globalThis.files.length;`,
      undefined,
      { kernel: "k", id: "cell_1" },
    );
    assert.equal(first.success, true, text(first));
    assert.match(text(first), /^Kernel k: cell 1 \(new\)\n2/u);
    const second = await h.run(
      `const content = await tools.Read({ file_path: globalThis.files[1] }); return globalThis.files.length + ":" + content.split("TODO").length;`,
      undefined,
      { kernel: "k", id: "cell_2" },
    );
    assert.equal(second.success, true, text(second));
    assert.match(text(second), /^Kernel k: cell 2\n2:3/u);
    assert.deepEqual(
      h.hookCalls.filter((call) => call.event === "PreToolUse").map((call) => call.tool),
      ["RunCode", "Grep", "RunCode", "Read"],
    );
    // The tools of a cell are the ones offered for its step.
    const narrowed = await h.run(`try { await tools.Grep({ pattern: "x" }); return "called"; } catch (error) { return error.message; }`, ["RunCode", "Read"], {
      kernel: "k",
      id: "cell_3",
    });
    assert.match(text(narrowed), /not available to this program/u);
    // An exception in a cell keeps the kernel and its state.
    const thrown = await h.run(`throw new Error("oops");`, undefined, { kernel: "k", id: "cell_4" });
    assert.equal(thrown.success, false);
    const after = await h.run(`return typeof globalThis.files;`, undefined, { kernel: "k", id: "cell_5" });
    assert.match(text(after), /^Kernel k: cell 5\nobject/u);
    // Another session never sees this kernel.
    const other = harness({ sessionId: "other-session" });
    const isolated = await other.run(`return typeof globalThis.files;`, undefined, { kernel: "k", id: "cell_x" });
    assert.match(text(isolated), /^Kernel k: cell 1 \(new\)\nundefined/u);
    // reset_kernel starts fresh.
    const reset = await h.run(`return typeof globalThis.files;`, undefined, { kernel: "k", reset_kernel: true, id: "cell_6" });
    assert.match(text(reset), /^Kernel k: cell 1 \(new\)\nundefined/u);
  } finally {
    endAllRunCodeKernels();
  }
});

test("a cell that times out ends its kernel and the next cell starts fresh", async () => {
  const h = harness({ sessionId: "timeout-session" });
  try {
    await h.run(`globalThis.kept = 1; return "set";`, undefined, { kernel: "t", id: "c1" });
    const stuck = await h.run(`for (;;) {}`, undefined, { kernel: "t", timeout_ms: 1_000, id: "c2" });
    assert.equal(stuck.success, false);
    assert.match(text(stuck), /The kernel ended; its state was lost\./u);
    const next = await h.run(`return typeof globalThis.kept;`, undefined, { kernel: "t", id: "c3" });
    assert.match(text(next), /^Kernel t: cell 1 \(new\)\nundefined/u);
  } finally {
    endAllRunCodeKernels();
  }
});

test("a tools object kept from an earlier cell cannot call a tool the current step does not offer", async () => {
  const h = harness({ sessionId: "stale-tools-session" });
  try {
    await h.run(`globalThis.old = tools; return "kept";`, ["RunCode", "Grep", "Read"], { kernel: "s", id: "s1" });
    const result = await h.run(
      `try { await globalThis.old.Grep({ pattern: "TODO" }); return "called"; } catch (error) { return error.message; }`,
      ["RunCode", "Read"],
      { kernel: "s", id: "s2" },
    );
    assert.match(text(result), /not available to this program/u);
    assert.deepEqual(
      h.hookCalls.filter((call) => call.event === "PreToolUse" && call.tool === "Grep"),
      [],
      "the refused call never reached the executor",
    );
  } finally {
    endAllRunCodeKernels();
  }
});

test("running out of memory ends the kernel; closing the session ends its kernels", { timeout: 120_000 }, async () => {
  const h = harness({ sessionId: "oom-session" });
  try {
    await h.run(`globalThis.kept = 1; return "set";`, undefined, { kernel: "m", id: "m1" });
    const oom = await h.run(`globalThis.big = []; for (;;) globalThis.big.push(new Array(1e6).fill(1));`, undefined, {
      kernel: "m",
      timeout_ms: 60_000,
      id: "m2",
    });
    assert.equal(oom.success, false);
    assert.match(text(oom), /out of memory|ended unexpectedly/u);
    assert.match(text(oom), /The kernel ended; its state was lost\./u);
    const after = await h.run(`return typeof globalThis.kept;`, undefined, { kernel: "m", id: "m3" });
    assert.match(text(after), /^Kernel m: cell 1 \(new\)\nundefined/u);
    endRunCodeKernelsForSession("oom-session");
    const reopened = await h.run(`return typeof globalThis.kept;`, undefined, { kernel: "m", id: "m4" });
    assert.match(text(reopened), /^Kernel m: cell 1 \(new\)/u, "the closed session's kernel is gone");
  } finally {
    endAllRunCodeKernels();
  }
});

test("models.classify() normalizes a stub backend response through the bridge", async () => {
  const seen: unknown[] = [];
  const h = harness({
    modelsClassifyBackend: {
      classify: async (request) => {
        seen.push(request);
        return { responseId: "resp_1", model: "prov/mod", scores: { bug: 0.2, feature: 0.8 } };
      },
    },
  });
  const result = await h.run(`
    const parsed = JSON.parse(await models.classify({ text: "it crashes on start", labels: ["bug", "feature"] }));
    return parsed;
  `);
  assert.equal(result.success, true, text(result));
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0], { text: "it crashes on start", labels: ["bug", "feature"], multiLabel: false });
  assert.match(text(result), /"topLabel": "feature"/u);
  assert.match(text(result), /"responseId": "resp_1"/u);
  assert.match(text(result), /"model": "prov\/mod"/u);
});

test("models.classify() fails closed when no backend is supplied", async () => {
  const h = harness();
  const result = await h.run(`
    try {
      await models.classify({ text: "hello", labels: ["a", "b"] });
      return "classified";
    } catch (error) {
      return error.name + ": " + error.message;
    }
  `);
  assert.equal(result.success, true, text(result));
  assert.match(text(result), /ToolError: models\.classify\(\) is not available in this session\./u);
});

test("models.classify() rejects invalid requests and multiLabel before calling the backend", async () => {
  const calls: unknown[] = [];
  const h = harness({
    modelsClassifyBackend: {
      classify: async (request) => {
        calls.push(request);
        return { responseId: "resp_1", model: "prov/mod", scores: { a: 1, b: 0 } };
      },
    },
  });
  const invalid = await h.run(`
    try {
      await models.classify({ text: "", labels: ["only"] });
      return "classified";
    } catch (error) {
      return error.name + ": " + error.message;
    }
  `);
  assert.equal(invalid.success, true, text(invalid));
  assert.match(text(invalid), /Invalid models\.classify\(\) request/u);
  const multi = await h.run(`
    try {
      await models.classify({ text: "hello", labels: ["a", "b"], multiLabel: true });
      return "classified";
    } catch (error) {
      return error.name + ": " + error.message;
    }
  `);
  assert.equal(multi.success, true, text(multi));
  assert.match(text(multi), /does not support multiLabel/u);
  assert.equal(calls.length, 0, "neither invalid nor multiLabel requests reach the backend");
});
