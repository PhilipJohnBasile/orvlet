// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/hook-fail-closed-row1647.test.ts
// Fail-closed hooks (specs/hooks.md, "Fail-closed hooks"; ledger row 1647): a hook set to
// `onFailure: "block"` that cannot start, times out or exits with an unexpected status blocks the
// action it gates, naming the hook; `allow` (the default) records the failure and lets it through.
import assert from "node:assert/strict";
import test from "node:test";
import {
  HookConfigSchema,
  HookEventName,
  HooksRuntimeConfigPatchSchema,
  SessionEventType,
  type ExecutionPort,
  type ExecutionResult,
  type HookInput,
  type SessionEvent,
} from "@orvlet/contracts";
import { createConfiguredHookRunner } from "../src/hooks/configured-runner.ts";
import { createInMemoryHookRunner } from "../src/hooks/runner.ts";

function preToolUse(): HookInput {
  return {
    cwd: "/work",
    hookEventName: HookEventName.PreToolUse,
    mode: "default",
    sessionId: "session-1",
    timestamp: "2026-10-20T00:00:00.000Z",
    toolCallId: "call-1",
    toolInput: { command: "ls" },
    toolName: "Bash",
    traceId: "trace-1",
  } as never;
}

function result(partial: Partial<ExecutionResult>): ExecutionResult {
  return {
    status: "completed",
    exitCode: 0,
    stdout: { text: "", bytes: 0, truncated: false },
    stderr: { text: "", bytes: 0, truncated: false },
    durationMs: 1,
    ...partial,
  } as ExecutionResult;
}

function portReturning(run: () => Promise<ExecutionResult>): ExecutionPort {
  return { run } as unknown as ExecutionPort;
}

function runner(onFailure: "allow" | "block" | undefined, port: ExecutionPort, events: SessionEvent[], timeoutMs = 5_000) {
  const runner = createConfiguredHookRunner({
    config: {
      enabled: true,
      maxOutputBytes: 32_768,
      timeoutMs,
      events: {
        PreToolUse: [
          {
            matcher: "Bash",
            hooks: [
              {
                type: "command",
                command: "./guard.sh",
                statusMessage: "Shell guard",
                ...(onFailure ? { onFailure } : {}),
              },
            ],
          },
        ],
      },
    },
    emitEvent: async (event) => {
      events.push(event);
    },
    executionPort: port,
    getWorkingDirectory: () => "/work",
  });
  assert.ok(runner);
  return runner;
}

test("the onFailure field is part of the public hook configuration schema", () => {
  for (const value of ["allow", "block"] as const) {
    const parsed = HookConfigSchema.parse({ type: "command", command: "true", onFailure: value });
    assert.equal(parsed.onFailure, value);
    const processHook = HookConfigSchema.parse({ type: "process", command: "/bin/true", onFailure: value });
    assert.equal(processHook.onFailure, value);
  }
  assert.equal(HookConfigSchema.safeParse({ type: "command", command: "true", onFailure: "deny" }).success, false);
  const patch = HooksRuntimeConfigPatchSchema.parse({
    events: { PreToolUse: [{ hooks: [{ type: "command", command: "true", onFailure: "block" }] }] },
  });
  assert.equal(patch.events?.PreToolUse?.[0]?.hooks[0]?.onFailure, "block");
});

test("a block hook that exits with an unexpected status denies the tool call and names the hook", async () => {
  const events: SessionEvent[] = [];
  const port = portReturning(async () =>
    result({ status: "completed", exitCode: 1, stderr: { text: "guard crashed", bytes: 13, truncated: false } as never }),
  );
  const outcome = await runner("block", port, events).run(preToolUse(), { matchValue: "Bash" });
  assert.equal(outcome.permissionBehavior, "deny");
  assert.equal(outcome.blockRequested, true);
  assert.match(
    outcome.hookPermissionDecisionReason ?? "",
    /^Hook "Shell guard" failed and is set to block on failure: guard crashed$/u,
  );
  const blocked = events.find((event) => event.type === SessionEventType.HookRunBlocked);
  assert.ok(blocked, "the hook row is recorded as blocked");
  assert.match(String((blocked!.payload as { blockReason?: string }).blockReason), /Shell guard/u);
  assert.equal(events.some((event) => event.type === SessionEventType.HookRunFailed), false);
});

test("a block hook that cannot start denies the tool call", async () => {
  const events: SessionEvent[] = [];
  const port = portReturning(async () =>
    result({ status: "failed", exitCode: undefined, error: { message: "spawn ./guard.sh ENOENT" } as never }),
  );
  const outcome = await runner("block", port, events).run(preToolUse(), { matchValue: "Bash" });
  assert.equal(outcome.permissionBehavior, "deny");
  assert.match(outcome.hookPermissionDecisionReason ?? "", /ENOENT/u);
});

test("a block hook that times out denies the tool call; the same hook set to allow lets it through", async () => {
  const never = () => new Promise<ExecutionResult>(() => undefined);
  const blockedEvents: SessionEvent[] = [];
  const blocked = await runner("block", portReturning(never), blockedEvents, 50).run(preToolUse(), {
    matchValue: "Bash",
  });
  assert.equal(blocked.permissionBehavior, "deny");
  assert.match(blocked.hookPermissionDecisionReason ?? "", /^Hook "Shell guard" timed out and is set to block on failure/u);

  for (const policy of ["allow", undefined] as const) {
    const events: SessionEvent[] = [];
    const allowed = await runner(policy, portReturning(never), events, 50).run(preToolUse(), { matchValue: "Bash" });
    assert.equal(allowed.permissionBehavior, undefined, `onFailure ${policy ?? "(default)"} does not deny`);
    assert.equal(allowed.blockRequested, undefined);
    const failed = events.find((event) => event.type === SessionEventType.HookRunFailed);
    assert.ok(failed, "the failure is still shown on the hook's row as a warning");
    assert.equal((failed!.payload as { outcome?: string }).outcome, "timed_out");
  }
});

test("a successful block hook behaves exactly like any other hook", async () => {
  const events: SessionEvent[] = [];
  const outcome = await runner("block", portReturning(async () => result({})), events).run(preToolUse(), {
    matchValue: "Bash",
  });
  assert.equal(outcome.permissionBehavior, undefined);
  assert.ok(events.some((event) => event.type === SessionEventType.HookRunCompleted));
});

test("a run the user cancelled is not turned into a block", async () => {
  const controller = new AbortController();
  const hookRunner = createInMemoryHookRunner({
    hooks: [
      {
        callback: () => new Promise(() => undefined),
        event: HookEventName.PreToolUse,
        onFailure: "block",
        source: "test.guard",
      },
    ],
  });
  const running = hookRunner.run(preToolUse(), { signal: controller.signal });
  controller.abort(new Error("stopped"));
  const outcome = await running;
  assert.equal(outcome.permissionBehavior, undefined);
});

test("observing events and Stop never block, whatever onFailure says", async () => {
  for (const event of [HookEventName.PostToolUse, HookEventName.Stop, HookEventName.SessionEnd]) {
    const hookRunner = createInMemoryHookRunner({
      hooks: [
        {
          callback: () => {
            throw new Error("broken");
          },
          event,
          onFailure: "block",
          source: "test.guard",
        },
      ],
    });
    const outcome = await hookRunner.run({ ...preToolUse(), hookEventName: event } as never);
    assert.equal(outcome.blockRequested, undefined, event);
    assert.equal(outcome.stopShouldContinue, undefined, event);
    assert.equal(outcome.permissionBehavior, undefined, event);
  }
});

test("a failing block hook on UserPromptSubmit stops the prompt", async () => {
  const hookRunner = createInMemoryHookRunner({
    hooks: [
      {
        callback: () => {
          throw new Error("policy service unreachable");
        },
        event: HookEventName.UserPromptSubmit,
        onFailure: "block",
        source: "config.UserPromptSubmit.0.0",
      },
    ],
  });
  const outcome = await hookRunner.run({ ...preToolUse(), hookEventName: HookEventName.UserPromptSubmit, prompt: "hi" } as never);
  assert.equal(outcome.preventContinuation, true);
  assert.match(outcome.stopReason ?? "", /policy service unreachable/u);
});

test("an async hook ignores onFailure: it runs after the action started", () => {
  const hookRunner = createConfiguredHookRunner({
    config: {
      enabled: true,
      maxOutputBytes: 32_768,
      timeoutMs: 1_000,
      events: { PreToolUse: [{ hooks: [{ type: "command", command: "x", async: true, onFailure: "block" }] }] },
    },
    executionPort: portReturning(async () => result({})),
    getWorkingDirectory: () => "/work",
  }) as unknown as { hooks: Array<{ onFailure?: string }> };
  assert.equal(hookRunner.hooks[0]!.onFailure, undefined);
});
