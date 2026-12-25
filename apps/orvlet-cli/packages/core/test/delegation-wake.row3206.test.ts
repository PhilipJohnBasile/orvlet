// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/delegation-wake.row3206.test.ts
// Row 3206 clauses the 20261105 verdict left without tests, run against the real wake machinery:
// a completion batch starts a turn on a parent whose turn already ended (wake:true is the default;
// only a user-stopped task's notice carries wake:false — specs/background-stop-no-wake.md), a
// sibling's wake survives sharing a batch with a user-stopped task's notice, a wake left on an old
// branch generation (the parent was rewound to a checkpoint) never starts a turn there, and a
// child's message reaches a busy parent as a steering entry without starting a second turn.
// The last two tests pin the clauses that audit left open at the task layer: a queued provider
// switch never ends running background work, and a delegated child that halted on a provider
// usage limit (still "running" while the retry waits) is cancelled by task_stop's exact call path.
import assert from "node:assert/strict";
import test from "node:test";
import { SessionEventType } from "@orvlet/contracts";
import {
  createRuntimeCommandId,
  createRuntimeCommandQueue,
  type RuntimeCommand,
} from "../src/runtime/command-queue.ts";
import { InMemoryRuntimeTaskRegistry } from "../src/runtime-task/registry.ts";
import { setSessionModelSelection } from "../src/runtime/methods/config.ts";
import { cancelRunningRuntimeBackgroundTasks, hasRunningBackgroundTasks } from "../src/runtime/methods/background.ts";
import { stopBackgroundTask } from "../src/runtime/methods/background-stop-target.ts";
import { enqueueBackgroundTaskNotification } from "../src/runtime/methods/background-notifications.ts";
import { drainRuntimeCommandQueue } from "../src/runtime/methods/runtime-command-queue.ts";
import { drainPendingRuntimeCommandsForActiveLoop } from "../src/runtime/methods/runtime-command-active-loop.ts";

interface FakeTurnCall {
  text: string;
  options: Record<string, unknown>;
}

interface FakeRuntime {
  shuttingDown: boolean;
  branchGeneration: number;
  sessionId: string;
  config: Record<string, unknown>;
  runtimeTaskRegistry: { get: (id: string) => Record<string, unknown> | undefined };
  runtimeCommandQueue: ReturnType<typeof createRuntimeCommandQueue>;
  runtimeCommandDrainActive: boolean;
  foregroundPromotionLease: undefined;
  activeForegroundExecution: unknown;
  backgroundTaskNotificationsSealed: boolean;
  sessionStore: undefined;
  messageHistory: { addUser: (text: string, metadata: unknown) => void };
  turnCalls: FakeTurnCall[];
  userEntries: Array<{ text: string; metadata: unknown }>;
  notices: Array<Record<string, unknown>>;
  appendedEvents: Array<{ type: string; payload: unknown }>;
  ensureContextInitialized: () => Promise<void>;
  persistSyntheticUserNoticeForSession: (input: Record<string, unknown>) => Promise<void>;
  executeTurnCommand: (text: string, _images: unknown, options: Record<string, unknown>) => Promise<void>;
  appendEvent: (event: { type: string; payload: unknown }) => Promise<void>;
  createEvent: (type: string, payload: unknown) => { type: string; payload: unknown };
  enqueueRuntimeCommand: (command: RuntimeCommand) => void;
  logger: undefined;
}

function fakeRuntime(taskBy: Record<string, Record<string, unknown>> = {}): FakeRuntime {
  const queue = createRuntimeCommandQueue();
  const runtime: FakeRuntime = {
    shuttingDown: false,
    branchGeneration: 3,
    sessionId: "sess-row3206",
    // Verification disabled keeps the post-command continuation loop inert: these tests assert the
    // wake decision (does a turn start at all), not goal continuation.
    config: { targetCompletionVerification: { enabled: false } },
    runtimeTaskRegistry: { get: (id: string) => taskBy[id] },
    runtimeCommandQueue: queue,
    runtimeCommandDrainActive: false,
    foregroundPromotionLease: undefined,
    activeForegroundExecution: undefined,
    backgroundTaskNotificationsSealed: false,
    sessionStore: undefined,
    messageHistory: {
      addUser: (text: string, metadata: unknown) => {
        runtime.userEntries.push({ text, metadata });
      },
    },
    turnCalls: [],
    userEntries: [],
    notices: [],
    appendedEvents: [],
    ensureContextInitialized: async () => {},
    persistSyntheticUserNoticeForSession: async (input: Record<string, unknown>) => {
      runtime.notices.push(input);
    },
    executeTurnCommand: async (text: string, _images: unknown, options: Record<string, unknown>) => {
      runtime.turnCalls.push({ text, options });
    },
    appendEvent: async (event: { type: string; payload: unknown }) => {
      runtime.appendedEvents.push(event);
    },
    createEvent: (type: string, payload: unknown) => ({ type, payload }),
    enqueueRuntimeCommand: (command: RuntimeCommand) => {
      queue.enqueue(command);
    },
    logger: undefined,
  };
  return runtime;
}

const trace = {} as never;

function childCompletionNotice(taskId: string, text: string) {
  return {
    originMeta: { backgroundSource: "subagent" as const, title: "child audit", workId: taskId },
    taskId,
    text,
    traceContext: trace,
  };
}

test("a child's completion wakes the parent even though its turn already ended", async () => {
  const runtime = fakeRuntime({ "task-done": { branchGeneration: 3, type: "local_agent" } });
  enqueueBackgroundTaskNotification.call(runtime as never, childCompletionNotice("task-done", "Child finished: PASS"));
  assert.equal(runtime.runtimeCommandQueue.size(), 1, "the notice entered the command queue");
  await drainRuntimeCommandQueue.call(runtime as never);
  assert.equal(runtime.turnCalls.length, 1, "the idle parent (turn already ended) got a new turn");
  const call = runtime.turnCalls[0]!;
  assert.ok(call.text.includes("Child finished: PASS"), "the turn carries the child's result");
  assert.equal(call.options.inputSource, "background_task");
  assert.equal(call.options.inputVisibility, "model-only");
  assert.equal(call.options.backgroundSubagentResultConsumed, true);
  assert.ok(typeof call.options.inputId === "string" && call.options.inputId.length > 0);
  assert.equal(runtime.userEntries.length, 1, "the notice persisted once as a synthetic user entry");
  assert.deepEqual((runtime.userEntries[0]!.metadata as { inputPresentation: string }).inputPresentation, "task_notification");
});

test("a sibling's wake survives batching with a user-stopped task's notice", async () => {
  const runtime = fakeRuntime({
    "task-stopped": { branchGeneration: 3, stopInitiator: "user", type: "local_bash" },
    "task-done": { branchGeneration: 3, type: "local_agent" },
  });
  // The user stopped one sibling; its notice is recorded without waking (row 2192's policy)...
  enqueueBackgroundTaskNotification.call(runtime as never, {
    taskId: "task-stopped",
    text: "Sibling stopped by the user",
    traceContext: trace,
  });
  // ...while the other sibling finished normally. Both notices are queued before any drain, so
  // they batch; the finished sibling's wake must survive the batch.
  enqueueBackgroundTaskNotification.call(runtime as never, childCompletionNotice("task-done", "Sibling finished: DONE"));
  const queued = runtime.runtimeCommandQueue.snapshot();
  assert.equal(queued.length, 2);
  assert.equal((queued.find((command) => command.mode === "task-notification" && "taskId" in command && command.taskId === "task-stopped") as { wake?: boolean }).wake, false);
  await drainRuntimeCommandQueue.call(runtime as never);
  assert.equal(runtime.turnCalls.length, 1, "the batch still wakes the parent for the finished sibling");
  assert.ok(runtime.turnCalls[0]!.text.includes("Sibling finished: DONE"));
});

test("every user-stopped notice is recorded without waking, and the chat learns of the stop", async () => {
  const runtime = fakeRuntime({ "task-stopped": { branchGeneration: 3, description: "cargo check", stopInitiator: "user", type: "local_bash" } });
  enqueueBackgroundTaskNotification.call(runtime as never, {
    taskId: "task-stopped",
    text: "Sibling stopped by the user",
    traceContext: trace,
  });
  await drainRuntimeCommandQueue.call(runtime as never);
  assert.equal(runtime.turnCalls.length, 0, "no wake for a stop the user asked for");
  assert.equal(runtime.userEntries.length, 1, "the notice is still recorded");
  const stopped = runtime.appendedEvents.find((event) => event.type === SessionEventType.ContextReloaded);
  assert.ok(stopped, "a reload marker tells the chat about the stop");
  assert.match(String((stopped.payload as { summary: string }).summary), /was stopped.*not woken/u);
});

test("a wake left on an old branch generation does not wake the rewound parent", async () => {
  const runtime = fakeRuntime({ "task-done": { branchGeneration: 3, type: "local_agent" } });
  enqueueBackgroundTaskNotification.call(runtime as never, childCompletionNotice("task-done", "Child finished: PASS"));
  // The parent rewound to a checkpoint after the notice was queued: the branch generation advanced,
  // so this wake belongs to a discarded branch and must not start a turn on the rewound parent.
  runtime.branchGeneration = 4;
  const queued = runtime.runtimeCommandQueue.snapshot();
  assert.equal(queued.length, 1, "the notice is queued on the child's (old) branch generation");
  assert.equal((queued[0] as { branchGeneration: number }).branchGeneration, 3);
  await drainRuntimeCommandQueue.call(runtime as never);
  assert.equal(runtime.turnCalls.length, 0, "the checkpointed parent is not woken by an old-branch wake");
  assert.equal(runtime.userEntries.length, 0, "the stale notice never reaches the transcript");
});

test("a child's message reaches a busy parent as a steering entry without a second turn", async () => {
  const runtime = fakeRuntime();
  runtime.runtimeCommandQueue.enqueue({
    agentId: "agent-a",
    agentType: "explore",
    branchGeneration: 3,
    childSessionId: "sess-child",
    childToolCallId: "tcl-child",
    createdAt: new Date(),
    id: createRuntimeCommandId(),
    messageLength: 41,
    mode: "subagent-message",
    priority: "next",
    responseId: "resp-1",
    source: "subagent_message",
    summary: "child asks about the target port",
    text: "Child question: should the fixture bind port 8080?",
    traceContext: trace,
  } as RuntimeCommand);
  // The parent is mid-turn (the active loop calls this between rounds): the question surfaces as a
  // steering entry in the CURRENT turn; no new turn starts and the queue empties.
  const drained = await drainPendingRuntimeCommandsForActiveLoop.call(runtime as never);
  assert.equal(drained.consumedCommandIds.length, 1);
  assert.equal(runtime.turnCalls.length, 0, "the busy parent's current turn continues; no second turn");
  assert.equal(drained.runtimeEntries.length, 1);
  assert.match(JSON.stringify(drained.runtimeEntries), /should the fixture bind port 8080/u);
  assert.equal(runtime.userEntries.length, 1, "the question persisted once");
  assert.deepEqual((runtime.userEntries[0]!.metadata as { inputPresentation: string }).inputPresentation, "subagent_reply_steer");
  assert.equal(runtime.runtimeCommandQueue.size(), 0);
});

test("queued provider switches do not end running background work", async () => {
  const registry = new InMemoryRuntimeTaskRegistry();
  registry.register({
    agentId: "general",
    agentType: "general",
    branchGeneration: 1,
    description: "npm test started before the switch",
    isBackgrounded: true,
    startedAt: new Date(),
    status: "running",
    taskId: "task-bg-before-switch",
    type: "local_bash",
  });
  const stopCalls: string[] = [];
  const runtime = {
    config: {},
    logger: undefined,
    rootTraceContext: {},
    runtimeTaskRegistry: registry,
    sessionModelSelection: { modelId: "model-a", providerId: "acme-a" },
    stopBackgroundTask: async (taskId: string) => {
      stopCalls.push(taskId);
      return { ok: true, status: "cancelled" as const, taskId };
    },
  };
  // The landing point of a queued v4 switchModelConfig: setSessionModelSelection replaces the
  // session's selection (turn-model.ts applies it the same way midflight) and touches nothing else.
  setSessionModelSelection.call(runtime as never, { modelId: "model-b", providerId: "acme-b" });
  setSessionModelSelection.call(runtime as never, { modelId: "model-c", providerId: "acme-c" });
  assert.deepEqual(runtime.sessionModelSelection, { modelId: "model-c", providerId: "acme-c" });
  const untouched = registry.get("task-bg-before-switch")!;
  assert.equal(untouched.status, "running", "the switch left the task running");
  assert.equal(untouched.isBackgrounded, true);
  assert.equal(untouched.stopInitiator, undefined, "the switch left the task's registry entry untouched");
  assert.equal(hasRunningBackgroundTasks.call(runtime as never), true, "the background task is still running after two queued switches");
  assert.deepEqual(stopCalls, [], "no stop was requested on the parent's background work");
  // The only bulk-cancel path in the runtime is subagent-child cleanup; on this parent session it
  // declines, which is why nothing in the switch path can end background work either.
  await cancelRunningRuntimeBackgroundTasks.call(runtime as never, { reason: "subagent_cancelled" });
  assert.deepEqual(stopCalls, [], "the bulk cleanup is scoped to subagent_child runtimes");
  assert.equal(hasRunningBackgroundTasks.call(runtime as never), true);
});

test("a delegated child that halted on a provider usage limit is cancelled by task_stop's call path", async () => {
  const registry = new InMemoryRuntimeTaskRegistry();
  registry.register({
    agentId: "general",
    agentType: "general",
    branchGeneration: 1,
    description: "audit the dependency tree",
    isBackgrounded: true,
    startedAt: new Date(),
    status: "running",
    taskId: "task-child-usage-limit",
    type: "local_agent",
  });
  const runtime = {
    rebuildProjection: async () => ({ backgroundTasks: [] }),
    rootTraceContext: {},
    runtimeTaskRegistry: registry,
    subagentPort: {
      // The real port ends the child run and returns its terminal snapshot; a child held in the
      // provider's retry backoff after a usage-limit refusal is still "running", so it is cancellable.
      stopTask: async (taskId: string) =>
        registry.update(taskId, (task) => ({ ...task, completedAt: new Date(), status: "cancelled" as const })),
    },
  };
  // Exactly what the task_stop tool handler calls (task-stop.ts: stopBackgroundTask with initiator "model").
  const result = await stopBackgroundTask.call(runtime as never, "task-child-usage-limit", { initiator: "model" });
  if (!result.ok) {
    throw new Error(`task_stop could not cancel the usage-limited child: ${result.reason}`);
  }
  assert.equal(result.status, "cancelled");
  assert.equal(result.type, "local_agent");
  assert.equal(result.command, "audit the dependency tree");
  const stopped = registry.get("task-child-usage-limit")!;
  assert.equal(stopped.status, "cancelled", "the usage-limited child reached a terminal cancelled state");
  assert.equal(stopped.stopInitiator, "model", "the cancel is recorded as model-initiated (task_stop), not a user panel stop");
});
