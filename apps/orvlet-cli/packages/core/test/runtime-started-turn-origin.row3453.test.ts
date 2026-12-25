// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/runtime-started-turn-origin.row3453.test.ts
// Row 3453, "Turns the runtime starts itself" (specs/dec-2026-audit-council-upgrades.md): a wake-up,
// a subagent's message and a goal continuation are the same kind of turn as the turn they come
// from, a stored wake replayed after a restart keeps that origin, and a runtime-started turn with
// no known origin fails closed to `automatic`. Runs the real command queue, notification, subagent
// message and continuation code against a minimal runtime; the turn itself is recorded, and its
// origin is resolved with the same function the turn start uses.
import assert from "node:assert/strict";
import test from "node:test";
import { createRuntimeCommandId, createRuntimeCommandQueue, type RuntimeCommand } from "../src/runtime/command-queue.ts";
import { enqueueBackgroundTaskNotification } from "../src/runtime/methods/background-notifications.ts";
import { enqueueSubagentMessage } from "../src/runtime/methods/subagent-messages.ts";
import { drainRuntimeCommandQueue } from "../src/runtime/methods/runtime-command-queue.ts";
import { restorableBackgroundWake } from "../src/runtime/methods/steering-input-discard.ts";
import * as latch from "../src/runtime/unattended-mode-latch.ts";
import { resumeInterruptedTurn } from "../src/runtime/interruption-resume.ts";

interface TurnCall { text: string; options: Record<string, unknown> }

// The stamp registry is new with this change; on older code it is absent and nothing is recorded.
const record = (runtime: object, turnId: string, stamp: { origin: string; automationId?: string }) =>
  (latch as unknown as { recordTurnOriginStamp?: (r: object, t: string, s: unknown) => void }).recordTurnOriginStamp?.(runtime, turnId, stamp);

function fakeRuntime(tasks: Record<string, Record<string, unknown>> = {}) {
  const queue = createRuntimeCommandQueue();
  const saved: Array<Record<string, unknown>> = [];
  const runtime = {
    shuttingDown: false,
    branchGeneration: 1,
    sessionId: "sess-row3453-origin",
    config: { targetCompletionVerification: { enabled: false } } as Record<string, unknown>,
    runtimeTaskRegistry: { get: (id: string) => tasks[id], all: () => [], list: () => [] },
    runtimeCommandQueue: queue,
    runtimeCommandDrainActive: false,
    foregroundPromotionLease: undefined,
    activeForegroundExecution: undefined,
    activeTurn: undefined,
    activeTurnStartReservation: undefined,
    backgroundTaskNotificationsSealed: false,
    sessionPersisted: true,
    sessionStore: {
      saveSessionInput: (input: Record<string, unknown>) => {
        saved.push(input);
        return undefined;
      },
    },
    saved,
    messageHistory: { addUser: () => {} },
    turnCalls: [] as TurnCall[],
    /** Called for a submitted prompt: the turn start records its stamp, as turn-command-begin does. */
    onPrompt: undefined as undefined | (() => void),
    goal: undefined as undefined | Record<string, unknown>,
    ensureContextInitialized: async () => {},
    persistSyntheticUserNoticeForSession: async () => {},
    getPlanEnabled: () => false,
    readSessionTargetForContext: async () => runtime.goal ?? null,
    executeTurnCommand: async (text: string, _images: unknown, options: Record<string, unknown>) => {
      runtime.turnCalls.push({ text, options });
      if (options.inputSource === undefined) runtime.onPrompt?.();
      if (options.inputSource === "goal-continuation") runtime.goal = undefined;
      return options.inputSource === "goal-continuation" ? { kind: "continued" } : { kind: "prompt" };
    },
    appendEvent: async () => {},
    createEvent: (type: string, payload: unknown) => ({ type, payload }),
    enqueueRuntimeCommand: (command: RuntimeCommand) => queue.enqueue(command),
    releaseTurnStart: () => {},
    logger: undefined,
  };
  return runtime;
}

const trace = {} as never;

function originOf(runtime: ReturnType<typeof fakeRuntime>, call: TurnCall): string {
  return latch.resolveRegularTurnUnattendedOrigin(runtime as never, {
    ...(call.options.turnOrigin ? { turnOrigin: call.options.turnOrigin as never } : {}),
    ...(call.options.automationId ? { automationId: call.options.automationId as string } : {}),
    ...(call.options.inputSource ? { inputSource: call.options.inputSource as string } : {}),
  } as never);
}

async function wakeFrom(stamp: { origin: string; automationId?: string } | undefined) {
  const runtime = fakeRuntime({ "task-bg": { branchGeneration: 1, turnId: "turn-origin", type: "local_bash" } });
  if (stamp) record(runtime, "turn-origin", stamp);
  enqueueBackgroundTaskNotification.call(runtime as never, { taskId: "task-bg", text: "Command finished", traceContext: trace });
  await drainRuntimeCommandQueue.call(runtime as never);
  assert.equal(runtime.turnCalls.length, 1, "the finished command woke the task");
  return { runtime, call: runtime.turnCalls[0]! };
}

test("a wake-up after a scheduled turn is a scheduled turn, with its automation", async () => {
  const { runtime, call } = await wakeFrom({ origin: "routine-cron", automationId: "automation-nightly" });
  assert.equal(call.options.inputSource, "background_task");
  assert.equal(originOf(runtime, call), "routine-cron");
  assert.equal(call.options.automationId, "automation-nightly", "the automation's tool limits apply again");
});

test("a wake-up after a remote message is a remote turn", async () => {
  const { runtime, call } = await wakeFrom({ origin: "remote-bridge" });
  assert.equal(originOf(runtime, call), "remote-bridge");
});

test("a wake-up after a person's interactive turn stays interactive", async () => {
  const { runtime, call } = await wakeFrom({ origin: "human-interactive" });
  assert.equal(originOf(runtime, call), "human-interactive");
});

test("a wake-up whose originating turn is unknown fails closed to automatic", async () => {
  const { runtime, call } = await wakeFrom(undefined);
  assert.equal(originOf(runtime, call), "automatic");
});

test("one wake-up for several notices takes the strictest origin", async () => {
  const runtime = fakeRuntime({
    "task-person": { branchGeneration: 1, turnId: "turn-person", type: "local_bash" },
    "task-cron": { branchGeneration: 1, turnId: "turn-cron", type: "local_bash" },
  });
  record(runtime, "turn-person", { origin: "human-interactive" });
  record(runtime, "turn-cron", { origin: "routine-cron", automationId: "automation-a" });
  enqueueBackgroundTaskNotification.call(runtime as never, { taskId: "task-person", text: "A done", traceContext: trace });
  enqueueBackgroundTaskNotification.call(runtime as never, { taskId: "task-cron", text: "B done", traceContext: trace });
  await drainRuntimeCommandQueue.call(runtime as never);
  assert.equal(runtime.turnCalls.length, 1);
  assert.equal(originOf(runtime, runtime.turnCalls[0]!), "routine-cron");
});

test("the stored notification keeps the origin, so a replay after a restart keeps it", async () => {
  const { runtime } = await wakeFrom({ origin: "routine-cron", automationId: "automation-nightly" });
  const stored = runtime.saved.find((input) => input.kind === "backgroundNotification");
  assert.ok(stored, "the notification was stored");
  assert.deepEqual((stored.payload as { originStamp?: unknown }).originStamp, { origin: "routine-cron", automationId: "automation-nightly" });
  const wake = restorableBackgroundWake({ id: "w1", kind: "backgroundNotification", status: "admitted", payload: stored.payload } as never);
  assert.deepEqual((wake as { originStamp?: unknown } | null)?.originStamp, { origin: "routine-cron", automationId: "automation-nightly" });
  // An older stored notice (no stamp) or a damaged one is replayed without one: it fails closed.
  for (const originStamp of [undefined, { origin: "root" }]) {
    const old = restorableBackgroundWake({ id: "w2", kind: "backgroundNotification", status: "admitted", payload: { text: "done", originStamp } } as never);
    assert.equal((old as { originStamp?: unknown } | null)?.originStamp, undefined);
    const replayed = fakeRuntime();
    replayed.enqueueRuntimeCommand({ branchGeneration: 1, createdAt: new Date(), id: createRuntimeCommandId(), mode: "task-notification", priority: "next", source: "background_task", text: "done", traceContext: trace } as RuntimeCommand);
    await drainRuntimeCommandQueue.call(replayed as never);
    assert.equal(originOf(replayed, replayed.turnCalls[0]!), "automatic");
  }
});

test("a subagent's message after a remote turn is a remote turn; an unknown one is automatic", async () => {
  for (const [stamp, expected] of [[{ origin: "remote-bridge" }, "remote-bridge"], [undefined, "automatic"]] as const) {
    const runtime = fakeRuntime({ "agent-1": { branchGeneration: 1, turnId: "turn-remote", type: "local_agent" } });
    if (stamp) record(runtime, "turn-remote", stamp);
    enqueueSubagentMessage.call(runtime as never, {
      agentId: "agent-1", agentType: "explore", childSessionId: "child-1", childToolCallId: "call-1",
      message: "Found it", responseId: "resp-1", summary: "found", traceContext: trace,
    } as never);
    (runtime as unknown as { persistSyntheticUserNoticeForSession: unknown }).persistSyntheticUserNoticeForSession = async () => {};
    await drainRuntimeCommandQueue.call(runtime as never);
    const call = runtime.turnCalls.find((entry) => entry.options.inputSource === "subagent_message");
    assert.ok(call, "the message started a turn");
    assert.equal(originOf(runtime, call), expected);
  }
});

test("a goal continuation after a scheduled turn is a scheduled turn", async () => {
  const runtime = fakeRuntime();
  runtime.goal = { targetID: "goal-1", status: "active", objective: "Finish the report", tokenBudget: null, tokensUsed: 0, timeUsedSeconds: 0 };
  runtime.onPrompt = () => record(runtime, "turn-scheduled", { origin: "routine-cron", automationId: "automation-report" });
  await new Promise<void>((resolve, reject) => {
    runtime.enqueueRuntimeCommand({
      createdAt: new Date(), id: createRuntimeCommandId(), mode: "prompt", priority: "next", traceContext: trace,
      input: "Scheduled: work on the report", attachments: undefined,
      options: { automationId: "automation-report", continueActiveTargetAfterTurn: true },
      resolve: () => resolve(), reject,
    } as unknown as RuntimeCommand);
    void drainRuntimeCommandQueue.call(runtime as never);
  });
  const continuation = runtime.turnCalls.find((entry) => entry.options.inputSource === "goal-continuation");
  assert.ok(continuation, "the goal continued after the scheduled turn");
  assert.equal(originOf(runtime, continuation), "routine-cron");
  assert.equal(continuation.options.automationId, "automation-report");
});

test("a resumed interrupted turn keeps the origin of the command that resumed it", async () => {
  const seen: Array<Record<string, unknown> | undefined> = [];
  const runtime = { executeTurn: async (_prompt: unknown, _content: unknown, options?: Record<string, unknown>) => (seen.push(options), {}) };
  const facts = { reason: "ended" as const, unknownToolCalls: [], pendingModelStep: false };
  await resumeInterruptedTurn.call(runtime as never, { ...facts, turnOrigin: "remote-bridge" });
  await resumeInterruptedTurn.call(runtime as never, facts);
  assert.equal(seen[0]?.turnOrigin, "remote-bridge", "a relayed resume is a remote-bridge turn");
  assert.equal(seen[0]?.inputSource, "interruption_resume");
  assert.equal(seen[1]?.turnOrigin, undefined, "a resume from this window is the person's own");
  assert.equal(latch.resolveRegularTurnUnattendedOrigin({ config: {} } as never, seen[0] as never), "remote-bridge");
  assert.equal(latch.resolveRegularTurnUnattendedOrigin({ config: {} } as never, seen[1] as never), "human-interactive");
});
