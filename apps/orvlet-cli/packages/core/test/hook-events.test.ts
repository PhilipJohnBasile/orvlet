// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/hook-events.test.ts
// SubagentStop, PreCompact, SessionEnd and Notification (specs/hooks.md): Claude-Code-compatible
// payloads, observation only (output never blocks), and failures never break the runtime.
import assert from "node:assert/strict";
import test from "node:test";
import {
  HookEventName,
  HookJSONOutputSchema,
  HooksRuntimeConfigPatchSchema,
  OBSERVATIONAL_HOOK_EVENTS,
  SessionEventType,
  type HookInput,
  type SessionEvent,
} from "@orvlet/contracts";
import { WORKSPACE_HOOK_EVENT_NAMES, workspaceHooksConfigSchema } from "../../../../../packages/shared/src/workspace-hook-config.ts";
import { createCompatibleHookStdin } from "../src/hooks/configured-runner-input.ts";
import { processHookOutput } from "../src/hooks/output.ts";
import { createInMemoryHookRunner } from "../src/hooks/runner.ts";
import {
  runPreCompactHooks,
  runSessionEndHooks,
  runSubagentStopHooks,
} from "../src/runtime/methods/hooks.ts";
import { runPermissionPromptNotificationHooks } from "../src/tool/executor/hook-flow.ts";
import { finishSubagentChildRun } from "../src/runtime/methods/subagent.ts";
import { executeTurn } from "../src/runtime/methods/turn.ts";

const NEW_EVENTS = [
  "SubagentStop",
  "PreCompact",
  "SessionEnd",
  "Notification",
  // Runtime events (specs/hooks.md, "Runtime events"; rows 1823, 1842).
  "PostCompact",
  "CwdChanged",
  "FileChanged",
  "InstructionsLoaded",
  "ConfigChange",
  "WorkspaceFolderAdded",
  "StopFailure",
  "TaskCreated",
  "ElicitationResult",
  "PermissionDenied",
] as const;
const trace = { traceId: "trace-1", turnId: "turn-1" } as never;

function base(hookEventName: string) {
  return {
    cwd: "/work",
    hookEventName,
    mode: "default",
    sessionId: "session-1",
    timestamp: "2026-09-25T00:00:00.000Z",
    traceId: "trace-1",
  } as never;
}

function fakeRuntime(run: (input: HookInput, options: unknown) => Promise<unknown>) {
  const warnings: string[] = [];
  const runtime = {
    config: { agentName: "orvlet" },
    getMode: () => "default",
    hookRunner: { run },
    logger: { warn: (message: string) => warnings.push(message) },
    rootTraceContext: trace,
    sessionEndHookRan: false,
    sessionId: "session-1",
    sessionStartHookRan: true,
    workingDirectory: "/work",
  };
  return { runtime: runtime as never as ThisParameterType<typeof runSessionEndHooks>, warnings, raw: runtime };
}

test("the new events are configurable everywhere hook events are declared", () => {
  for (const event of NEW_EVENTS) {
    assert.equal(HookEventName[event], event);
    assert.ok(OBSERVATIONAL_HOOK_EVENTS.has(event));
    assert.ok((WORKSPACE_HOOK_EVENT_NAMES as readonly string[]).includes(event));
    const matcher = [{ hooks: [{ type: "command", command: "true" }] }];
    assert.equal(HooksRuntimeConfigPatchSchema.safeParse({ events: { [event]: matcher } }).success, true, event);
    assert.equal(workspaceHooksConfigSchema.safeParse({ events: { [event]: matcher } }).success, true, event);
    assert.equal(
      HookJSONOutputSchema.safeParse({ hookSpecificOutput: { hookEventName: event } }).success,
      true,
      event,
    );
  }
  // Existing events keep their order, so digests of existing project hook files do not change.
  assert.deepEqual(WORKSPACE_HOOK_EVENT_NAMES.slice(0, 7), [
    "SessionStart",
    "UserPromptSubmit",
    "PreToolUse",
    "PermissionRequest",
    "PostToolUse",
    "PostToolUseFailure",
    "Stop",
  ]);
});

test("observational events ignore blocking output and context", () => {
  for (const event of NEW_EVENTS) {
    for (const output of [
      { continue: false, stopReason: "no" },
      { decision: "block" as const, reason: "no" },
      { additionalContext: "extra", systemMessage: "hi" },
    ]) {
      assert.deepEqual(processHookOutput(event, output), { additionalContexts: [] }, event);
    }
  }
  // Stop keeps its blocking semantics.
  assert.equal(processHookOutput(HookEventName.Stop, { decision: "block", reason: "go on" }).stopShouldContinue, true);
});

test("a hook that asks to block an observational event is reported as completed", async () => {
  const events: SessionEvent[] = [];
  const runner = createInMemoryHookRunner({
    emitEvent: async (event) => {
      events.push(event);
    },
    hooks: [{ event: HookEventName.Notification, callback: () => ({ continue: false, reason: "no" }) }],
  });
  const result = await runner.run({
    ...(base("Notification") as object),
    message: "Orvlet needs your permission to use Bash",
    notificationType: "permission_prompt",
  } as HookInput);
  assert.deepEqual(result, { additionalContexts: [] });
  assert.deepEqual(
    events.map((event) => event.type),
    [SessionEventType.HookRunStarted, SessionEventType.HookRunCompleted],
  );
});

test("stdin payloads carry Claude-Code-compatible fields", async () => {
  const read = async (input: HookInput) => {
    const stdin = await createCompatibleHookStdin(input);
    try {
      return JSON.parse(stdin.value) as Record<string, unknown>;
    } finally {
      await stdin.cleanup();
    }
  };
  const subagent = await read({
    ...(base("SubagentStop") as object),
    agentId: "a1",
    agentType: "general-purpose",
    outcome: "completed",
    responsePreview: "done",
    responseText: "done",
    stopHookActive: false,
    subagentSessionId: "child-1",
  } as HookInput);
  assert.equal(subagent.hook_event_name, "SubagentStop");
  assert.equal(subagent.session_id, "session-1");
  assert.equal(subagent.agent_id, "a1");
  assert.equal(subagent.agent_type, "general-purpose");
  assert.equal(subagent.stop_hook_active, false);
  assert.equal(subagent.last_assistant_message, "done");
  assert.equal(typeof subagent.transcript_path, "string");

  const compact = await read({
    ...(base("PreCompact") as object),
    compactTrigger: "reactive",
    customInstructions: "",
    trigger: "auto",
  } as HookInput);
  assert.equal(compact.trigger, "auto");
  assert.equal(compact.custom_instructions, "");

  const end = await read({ ...(base("SessionEnd") as object), reason: "other" } as HookInput);
  assert.equal(end.reason, "other");

  const notification = await read({
    ...(base("Notification") as object),
    message: "Orvlet needs your permission to use Bash",
    notificationType: "permission_prompt",
    title: "Permission needed",
  } as HookInput);
  assert.equal(notification.message, "Orvlet needs your permission to use Bash");
  assert.equal(notification.notification_type, "permission_prompt");
  assert.equal(notification.title, "Permission needed");
  assert.equal("tool_name" in notification, false);
});

test("SubagentStop and PreCompact send their facts and match on agent type and trigger", async () => {
  const seen: Array<{ input: HookInput; options: unknown }> = [];
  const { runtime } = fakeRuntime(async (input, options) => {
    seen.push({ input, options });
    return { additionalContexts: [] };
  });
  await runSubagentStopHooks.call(runtime, {
    agentId: "a1",
    agentType: "Explore",
    subagentSessionId: "child-1",
    outcome: "failed",
    response: "",
    traceContext: trace,
  });
  await runPreCompactHooks.call(runtime, {
    compactTrigger: "manual",
    customInstructions: "keep the plan",
    traceContext: trace,
  });
  await runPreCompactHooks.call(runtime, { compactTrigger: "reactive", customInstructions: undefined, traceContext: trace });
  const [subagent, manual, reactive] = seen;
  assert.equal(subagent?.input.hookEventName, "SubagentStop");
  assert.equal((subagent!.input as { outcome: string }).outcome, "failed");
  assert.equal((subagent!.options as { matchValue: string }).matchValue, "Explore");
  assert.equal((manual!.input as { trigger: string }).trigger, "manual");
  assert.equal((manual!.input as { customInstructions: string }).customInstructions, "keep the plan");
  assert.equal((reactive!.input as { trigger: string }).trigger, "auto");
  assert.equal((reactive!.input as { compactTrigger: string }).compactTrigger, "reactive");
  assert.equal((reactive!.options as { matchValue: string }).matchValue, "auto");
});

test("SessionEnd runs once, only for a session that started", async () => {
  let runs = 0;
  const { runtime, raw } = fakeRuntime(async () => {
    runs += 1;
    return { additionalContexts: [] };
  });
  raw.sessionStartHookRan = false;
  await runSessionEndHooks.call(runtime, "other");
  assert.equal(runs, 0);
  raw.sessionStartHookRan = true;
  await runSessionEndHooks.call(runtime, "other");
  await runSessionEndHooks.call(runtime, "other");
  assert.equal(runs, 1);
});

test("a failing observational hook run is logged and never thrown", async () => {
  const { runtime, warnings } = fakeRuntime(async () => {
    throw new Error("runner broke");
  });
  await runSessionEndHooks.call(runtime, "other");
  await runPreCompactHooks.call(runtime, { compactTrigger: "auto", customInstructions: undefined, traceContext: trace });
  assert.equal(warnings.length, 2);

  const logged: string[] = [];
  await runPermissionPromptNotificationHooks(
    {
      getWorkingDirectory: () => "/work",
      hookRunner: {
        run: async () => {
          throw new Error("runner broke");
        },
      },
      logger: { warn: (message: string) => logged.push(message) },
      sessionId: "session-1",
    } as never,
    { id: "call-1", name: "Bash" } as never,
    "default",
    trace,
  );
  assert.deepEqual(logged, ["Notification hook run failed"]);
});

test("a permission prompt sends a permission_prompt Notification", async () => {
  const seen: Array<{ input: HookInput; options: unknown }> = [];
  await runPermissionPromptNotificationHooks(
    {
      getWorkingDirectory: () => "/work",
      hookRunner: {
        run: async (input: HookInput, options: unknown) => {
          seen.push({ input, options });
          return { additionalContexts: [] };
        },
      },
      sessionId: "session-1",
    } as never,
    { id: "call-1", name: "Bash" } as never,
    "default",
    trace,
  );
  assert.equal(seen.length, 1);
  assert.deepEqual(
    {
      hookEventName: seen[0]?.input.hookEventName,
      message: (seen[0]!.input as { message: string }).message,
      notificationType: (seen[0]!.input as { notificationType: string }).notificationType,
    },
    {
      hookEventName: "Notification",
      message: "Orvlet needs your permission to use Bash",
      notificationType: "permission_prompt",
    },
  );
  assert.deepEqual(seen[0]?.options, { matchValue: "permission_prompt" });
});

test("a slow SubagentStop hook never delays the subagent's cleanup or its end", async () => {
  const order: string[] = [];
  let releaseHook: () => void = () => undefined;
  const hookDone = new Promise<void>((resolve) => (releaseHook = resolve));
  const started = Date.now();
  await finishSubagentChildRun({
    cancelled: true,
    childRuntime: {
      sealBackgroundTaskNotifications: () => {
        order.push("seal");
      },
      cancelRunningRuntimeBackgroundTasks: async () => {
        order.push("cancel");
      },
    } as never,
    runStopHook: async () => {
      order.push("hook-start");
      await hookDone;
      order.push("hook-end");
    },
    traceContext: trace,
  });
  assert.ok(Date.now() - started < 500, "the end did not wait for the hook");
  assert.deepEqual(order.slice(0, 2), ["seal", "cancel"]);
  assert.equal(order.includes("hook-end"), false);
  releaseHook();
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.deepEqual(order, ["seal", "cancel", "hook-start", "hook-end"]);
  // A failing hook is never an unhandled rejection.
  await finishSubagentChildRun({
    cancelled: false,
    childRuntime: { sealBackgroundTaskNotifications: () => undefined } as never,
    runStopHook: async () => {
      throw new Error("hook broke");
    },
    traceContext: trace,
  });
  await new Promise((resolve) => setTimeout(resolve, 5));
});

test("no new turn starts once the session began closing", async () => {
  await assert.rejects(
    executeTurn.call({ shuttingDown: true } as never, "hello"),
    /The session is closing; no new turn can start\./,
  );
});
