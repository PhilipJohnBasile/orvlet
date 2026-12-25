// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/bash-command-sandbox.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import type {
  CollaborationMode,
  ExecutionPort,
  ExecutionRequest,
  ExecutionResult,
  PermissionRuleset,
} from "@orvlet/contracts";
import type { CommandSandboxState } from "@orvlet/shared/command-sandbox";
import { PermissionService } from "../src/permission/service.ts";
import { applyPreToolPermissionDecision } from "../src/tool/executor/hook-flow.ts";
import { resolveRuntimePermissionCapability } from "../src/tool/executor/permission-capability.ts";
import { bashToolEntry } from "../src/tool/handlers/bash.ts";
import { detectCommandSandboxDenial } from "../src/tool/handlers/bash-sandbox-denial.ts";
import type { ToolExecutionContext } from "../src/tool/types.ts";

function state(overrides: Partial<CommandSandboxState> & { autoApprove?: boolean } = {}): CommandSandboxState {
  const { autoApprove = false, ...rest } = overrides;
  return {
    policy: { mode: "workspace-write", network: "off", autoApprove },
    source: "project",
    enforcement: "seatbelt",
    enforced: true,
    ...rest,
  };
}

function decide(
  input: Record<string, unknown>,
  sandbox: CommandSandboxState | undefined,
  mode: CollaborationMode = "build",
  projectRules: PermissionRuleset | null = null,
  planEnabled?: boolean,
) {
  const service = new PermissionService();
  const capability = resolveRuntimePermissionCapability(bashToolEntry, input, {
    workspaceRoot: "/work",
    workingDirectory: "/work",
    ...(sandbox ? { commandSandbox: sandbox } : {}),
  });
  return service.checkPermission(
    { toolName: "Bash", input, riskLevel: "high", mode, ...(planEnabled ? { planEnabled } : {}) },
    capability,
    projectRules,
  );
}

const WRITE = { command: "npm install left-pad" };

test("no sandbox: a writing command asks as before", () => {
  assert.equal(decide(WRITE, undefined).decision, "ask");
  assert.equal(decide(WRITE, state({ enforced: false, autoApprove: true })).decision, "ask");
});

test("sandbox without the automatic-approval switch still asks", () => {
  const result = decide(WRITE, state({ autoApprove: false }));
  assert.equal(result.decision, "ask");
  assert.equal(result.ruleId, "mode.build.highRisk");
});

test("automatic approval allows only sandboxed commands, with its own rule id", () => {
  const result = decide(WRITE, state({ autoApprove: true }));
  assert.equal(result.decision, "allow");
  assert.equal(result.ruleId, "sandbox.autoApprove");
  const edit = decide(WRITE, state({ autoApprove: true }), "edit");
  assert.equal(edit.ruleId, "sandbox.autoApprove");
});

test("automatic approval never applies when the platform cannot enforce the sandbox", () => {
  const result = decide(WRITE, state({ autoApprove: true, enforced: false, enforcement: "none" }));
  assert.equal(result.decision, "ask");
});

test("project ask and deny rules and plan mode win over automatic approval", () => {
  const ask = decide(WRITE, state({ autoApprove: true }), "build", {
    version: 1,
    ask: [{ toolName: "Bash", ruleContent: "npm install:*" }],
  });
  assert.equal(ask.decision, "ask");
  const deny = decide(WRITE, state({ autoApprove: true }), "build", {
    version: 1,
    deny: [{ toolName: "Bash", ruleContent: "npm install:*" }],
  });
  assert.equal(deny.decision, "deny");
  const plan = decide(WRITE, state({ autoApprove: true }), "plan", null, true);
  assert.equal(plan.decision, "deny");
});

test("automatic approval never runs a line a deny rule matches anywhere in it (specs/tool-approvals.md)", () => {
  const rules: PermissionRuleset = { version: 1, deny: [{ toolName: "Bash", ruleContent: "rm:*" }] };
  // As the executor does (permission-flow.ts): the Bash entry's own rule policy.
  const decideWithPolicy = (input: { command: string }) => {
    const runtime = { workspaceRoot: "/work", workingDirectory: "/work", commandSandbox: state({ autoApprove: true }) };
    const capability = resolveRuntimePermissionCapability(bashToolEntry, input, runtime);
    const rulePolicy = bashToolEntry.resolvePermissionRulePolicy?.(input, runtime);
    assert.ok(rulePolicy);
    return new PermissionService().checkPermission(
      { toolName: "Bash", input, riskLevel: "high", mode: "build" },
      capability,
      rules,
      rulePolicy,
    );
  };
  for (const command of [
    "rm -rf x > /dev/null",
    "echo $(rm -rf x)",
    "( rm -rf x )",
    "if true; then rm -rf x; fi",
    "\\rm -rf x",
    "/bin/rm -rf x",
    "sudo -iu root rm -rf x",
    "echo 'rm -rf x' | sh",
    "f() { rm -rf x; }; f",
  ]) {
    const result = decideWithPolicy({ command });
    assert.equal(result.decision, "deny", command);
    assert.equal(result.ruleId, "rule.project.deny", command);
  }
  assert.equal(decideWithPolicy(WRITE).ruleId, "sandbox.autoApprove");
});

test("leaving an enforced sandbox always asks: automatic approval, allow rules and Full access do not skip it", () => {
  const escape = { ...WRITE, dangerouslyDisableSandbox: true };
  const auto = decide(escape, state({ autoApprove: true }));
  assert.equal(auto.decision, "ask");
  assert.equal(auto.ruleId, "sandbox.escape");
  const allowed = decide(escape, state({ autoApprove: true }), "build", {
    version: 1,
    allow: [{ toolName: "Bash", ruleContent: "npm install:*" }],
  });
  assert.equal(allowed.decision, "ask");
  const yolo = decide(escape, state({ autoApprove: true }), "yolo");
  assert.equal(yolo.decision, "ask");
  const readOnlyEscape = decide({ command: "ls", dangerouslyDisableSandbox: true }, state());
  assert.equal(readOnlyEscape.decision, "ask", "the read-only fast path does not skip the escape prompt");
  const deny = decide(escape, state(), "build", {
    version: 1,
    deny: [{ toolName: "Bash", ruleContent: "npm install:*" }],
  });
  assert.equal(deny.decision, "deny");
  const plan = decide(escape, state(), "plan", null, true);
  assert.equal(plan.decision, "deny", "plan mode still refuses a writing command");
});

test("Turbo mode never asks: the sandbox escape and writing commands are allowed, hard denies still apply", () => {
  const escape = { ...WRITE, dangerouslyDisableSandbox: true };
  // Turbo allows leaving the sandbox; Full access (yolo) still asks for the same command.
  assert.equal(decide(escape, state(), "turbo").decision, "allow");
  assert.equal(decide(escape, state(), "turbo").ruleId, "mode.turbo");
  assert.equal(decide(escape, state(), "yolo").decision, "ask", "yolo still asks for the escape");
  // Turbo allows a writing command without asking.
  assert.equal(decide(WRITE, state(), "turbo").decision, "allow");
  // A project deny rule still denies a Turbo escape (hard deny before the mode bypass).
  const deny = decide(escape, state(), "turbo", {
    version: 1,
    deny: [{ toolName: "Bash", ruleContent: "npm install:*" }],
  });
  assert.equal(deny.decision, "deny");
  // Plan mode still refuses a Turbo escape.
  const plan = decide(escape, state(), "turbo", null, true);
  assert.equal(plan.decision, "deny", "plan mode still refuses a Turbo escape");
});

test("a PreToolUse hook allow does not skip the sandbox escape prompt", () => {
  const escape = { ...WRITE, dangerouslyDisableSandbox: true };
  for (const mode of ["build", "yolo"] as const) {
    const decision = decide(escape, state(), mode);
    assert.equal(decision.ruleId, "sandbox.escape");
    assert.equal(decision.alwaysAsk, true);
    const afterHook = applyPreToolPermissionDecision(
      decision,
      { additionalContexts: [], permissionBehavior: "allow" },
      mode,
    );
    assert.equal(afterHook.decision, "ask", `${mode}: the hook cannot answer the escape prompt`);
    assert.equal(afterHook.ruleId, "sandbox.escape");
  }
});

test("without an enforced sandbox, dangerouslyDisableSandbox changes nothing (Full access still allows)", () => {
  const escape = { ...WRITE, dangerouslyDisableSandbox: true };
  assert.equal(decide(escape, undefined, "yolo").decision, "allow");
  assert.equal(decide(escape, undefined, "build").ruleId, "mode.build.highRisk");
});

test("read-only commands keep their fast path inside the sandbox", () => {
  assert.equal(decide({ command: "ls -la" }, state()).decision, "allow");
});

function fakePort(sandbox: CommandSandboxState | undefined, result: Partial<ExecutionResult> = {}) {
  const requests: ExecutionRequest[] = [];
  const port: ExecutionPort = {
    async run(request) {
      requests.push(request);
      const now = new Date();
      return {
        status: "completed",
        exitCode: 0,
        stdout: { text: "", bytes: 0, truncated: false },
        stderr: { text: "", bytes: 0, truncated: false },
        durationMs: 1,
        timedOut: false,
        cancelled: false,
        startedAt: now,
        completedAt: now,
        ...result,
      };
    },
    ...(sandbox ? { resolveCommandSandbox: async () => sandbox } : {}),
  };
  return { port, requests };
}

function context(port: ExecutionPort, permissionRuleId?: string): ToolExecutionContext {
  return {
    toolCallId: "call-1",
    traceId: "trace-1",
    abortSignal: new AbortController().signal,
    executionPort: port,
    workingDirectory: "/work",
    workspaceRoot: "/work",
    sessionId: "session-1",
    ...(permissionRuleId ? { permissionRuleId } : {}),
  } as unknown as ToolExecutionContext;
}

test("the Bash handler requests enforcement only when the sandbox is enforced and not escaped", async () => {
  const enforced = fakePort(state({ autoApprove: true }));
  await bashToolEntry.handler({ command: "touch a" }, context(enforced.port));
  assert.deepEqual(enforced.requests[0]?.sandbox?.enforcement, {
    mode: "workspace-write",
    network: "off",
    workspaceRoot: "/work",
  });

  const escaped = fakePort(state());
  await bashToolEntry.handler({ command: "touch a", dangerouslyDisableSandbox: true }, context(escaped.port));
  assert.equal(escaped.requests[0]?.sandbox?.enforcement, undefined);

  const off = fakePort(state({ enforced: false, policy: { mode: "full-access", network: "on", autoApprove: false } }));
  await bashToolEntry.handler({ command: "touch a" }, context(off.port));
  assert.equal(off.requests[0]?.sandbox?.enforcement, undefined);
});

test("a command approved only by the sandbox is not run once the sandbox no longer applies", async () => {
  const weakened = fakePort(state({ enforced: false, policy: { mode: "full-access", network: "on", autoApprove: false } }));
  await assert.rejects(
    bashToolEntry.handler({ command: "touch a" }, context(weakened.port, "sandbox.autoApprove")),
    /setting changed before this command ran/u,
  );
  assert.equal(weakened.requests.length, 0);
});

test("a sandbox denial adds a note offering a re-run without the sandbox", async () => {
  const denied = fakePort(state(), {
    status: "failed",
    exitCode: 1,
    stdout: { text: "touch: /Users/u/x: Operation not permitted\n", bytes: 42, truncated: false },
  });
  const output = (await bashToolEntry.handler({ command: "touch ~/x" }, context(denied.port))) as {
    stderr: string;
  };
  assert.match(output.stderr, /\[Command sandbox: Workspace write, network off\]/u);
  assert.match(output.stderr, /dangerouslyDisableSandbox: true/u);
  assert.match(output.stderr, /asked to approve/u);
});

test("denial detection heuristics", () => {
  assert.equal(detectCommandSandboxDenial({ exitCode: 0, output: "Operation not permitted", network: "off" }), undefined);
  assert.equal(detectCommandSandboxDenial({ exitCode: 1, output: "zsh:1: operation not permitted: x", network: "on" })?.kind, "filesystem");
  assert.equal(detectCommandSandboxDenial({ exitCode: 6, output: "curl: (6) Could not resolve host: example.com", network: "off" })?.kind, "network");
  assert.equal(detectCommandSandboxDenial({ exitCode: 6, output: "curl: (6) Could not resolve host: example.com", network: "on" }), undefined);
  assert.equal(detectCommandSandboxDenial({ exitCode: 71, output: "sandbox-exec: sandbox_apply: Operation not permitted", network: "on" })?.kind, "startup");
  assert.equal(detectCommandSandboxDenial({ exitCode: 1, output: "error: tests failed", network: "off" }), undefined);
});
