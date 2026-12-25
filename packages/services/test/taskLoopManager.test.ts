// specs/task-loops.md "Verification": the loop owner with fake task, check and timer ports.
import assert from "node:assert/strict";
import test from "node:test";
import { Emitter } from "@orvlet/rpc";
import { buildRalphCheck, type OrvletStreamEvent, type StartTaskLoopRequest, type TaskLoopCommand, type TaskLoopSnapshot } from "@orvlet/shared";
import type { OrvletTaskTerminalOutcome } from "../src/session/orvletTaskService.js";
import type { SuccessCheckRequest, SuccessCheckResult } from "../src/recipes/successCheckRunner.js";
import { TaskLoopManager } from "../src/taskLoops/taskLoopManager.js";
import type { TaskLoopRuleDecision, TaskLoopTaskPort, TaskLoopTimers } from "../src/taskLoops/taskLoopPorts.js";

const WORKSPACE = "/tmp/loop-project";
const TASK = "task-1";

class FakeClock implements TaskLoopTimers {
  now = 1_000_000;
  private timers: { at: number; callback: () => void; id: number }[] = [];
  private nextId = 1;
  setTimeout(callback: () => void, ms: number): unknown {
    const id = this.nextId++;
    this.timers.push({ at: this.now + ms, callback, id });
    return id;
  }
  clearTimeout(handle: unknown): void {
    this.timers = this.timers.filter((timer) => timer.id !== handle);
  }
  pending(): number {
    return this.timers.length;
  }
  /** Advances time and runs every timer that became due. */
  async advance(ms: number): Promise<void> {
    this.now += ms;
    const due = this.timers.filter((timer) => timer.at <= this.now);
    this.timers = this.timers.filter((timer) => timer.at > this.now);
    for (const timer of due) timer.callback();
    await flush();
  }
}

async function flush(): Promise<void> {
  for (let index = 0; index < 10; index += 1) await new Promise((resolve) => setImmediate(resolve));
}

interface Harness {
  pending: Emitter<boolean>;
  manager: TaskLoopManager;
  clock: FakeClock;
  sends: Record<string, unknown>[];
  events: Emitter<OrvletStreamEvent>;
  outcomes: Emitter<OrvletTaskTerminalOutcome>;
  checks: SuccessCheckRequest[];
  snapshots: TaskLoopSnapshot[];
  state: {
    assistantText: string;
    usage: { tokens: number; costUsd: number | null };
    mode: string | null;
    rule: TaskLoopRuleDecision;
    /** A rule per command (named verification stages); falls back to `rule`. */
    ruleFor?: (command: string) => TaskLoopRuleDecision | undefined;
    checkResults: SuccessCheckResult[];
    sendError?: Error;
    /** When set, readUsage waits for it (a slow usage read). */
    usageGate?: Promise<void>;
  };
  /** Finishes the current loop turn: start event then terminal outcome. */
  finishTurn(outcome?: Partial<OrvletTaskTerminalOutcome>): Promise<void>;
  last(): TaskLoopSnapshot;
}

function createHarness(): Harness {
  const clock = new FakeClock();
  const events = new Emitter<OrvletStreamEvent>();
  const pending = new Emitter<boolean>();
  const outcomes = new Emitter<OrvletTaskTerminalOutcome>();
  const sends: Record<string, unknown>[] = [];
  const checks: SuccessCheckRequest[] = [];
  const snapshots: TaskLoopSnapshot[] = [];
  const state: Harness["state"] = {
    assistantText: "",
    usage: { tokens: 100, costUsd: null },
    mode: "build",
    rule: { behavior: "none" },
    checkResults: [],
  };
  const tasks: TaskLoopTaskPort = {
    sendPrompt: async (params) => {
      if (state.sendError) throw state.sendError;
      sends.push({ ...params });
    },
    onTerminalOutcome: () => outcomes.event,
    onTaskEvent: () => events.event,
    onPendingInteraction: () => pending.event,
    readLastAssistantText: async () => state.assistantText,
    readUsage: async () => {
      if (state.usageGate) await state.usageGate;
      return { ...state.usage };
    },
    readMode: async () => state.mode,
  };
  const manager = new TaskLoopManager({
    tasks,
    checks: {
      testRule: async (_ref, command) => state.ruleFor?.(command) ?? state.rule,
      resolveSandbox: async () => ({
        ok: true,
        sandbox: { enforcement: "seatbelt", mode: "workspace-write", network: "off", label: "Workspace write · network off" },
      }),
      run: async (request) => {
        checks.push(request);
        return state.checkResults.shift() ?? { exitCode: 0, timedOut: false, output: "" };
      },
    },
    timers: clock,
    now: () => clock.now,
  });
  manager.onDidChangeLoop((snapshot) => snapshots.push(snapshot));
  const harness: Harness = {
    pending,
    manager,
    clock,
    sends,
    events,
    outcomes,
    checks,
    snapshots,
    state,
    last: () => snapshots[snapshots.length - 1]!,
    async finishTurn(outcome = {}) {
      const inputId = String(sends[sends.length - 1]?.traceId);
      events.fire({ type: "task_run_started", taskId: TASK, traceId: inputId as never, inputId: inputId as never, startedAt: clock.now });
      outcomes.fire({ taskId: TASK, inputId, outcome: "succeeded", ...outcome });
      await flush();
    },
  };
  return harness;
}

function request(command: TaskLoopCommand, extra: Partial<StartTaskLoopRequest> = {}): StartTaskLoopRequest & { workspaceKey: string } {
  return { taskId: TASK, workspacePath: WORKSPACE, workspaceKey: WORKSPACE, command, ...extra };
}

const interval = (maxIterations: number, extra: Partial<Extract<TaskLoopCommand, { kind: "interval" }>> = {}): TaskLoopCommand => ({
  kind: "interval",
  intervalMs: 30_000,
  prompt: "say hi",
  maxIterations,
  ...extra,
});

const ralph = (maxIterations = 5, extra: Partial<Extract<TaskLoopCommand, { kind: "ralph" }>> = {}): TaskLoopCommand => ({
  kind: "ralph",
  check: { command: "node --test", timeoutMs: 60_000 },
  prompt: "fix the failing test",
  maxIterations,
  ...extra,
});

test("an interval loop runs N iterations a fixed delay after each turn, then finishes", async () => {
  const h = createHarness();
  const started = await h.manager.start(request(interval(3)));
  assert.equal(started.status, "running");
  assert.equal(h.sends.length, 1);
  await h.finishTurn();
  assert.equal(h.last().status, "waiting");
  assert.equal(h.last().nextRunAt, h.clock.now + 30_000);
  await h.clock.advance(29_000);
  assert.equal(h.sends.length, 1, "nothing is sent before the interval elapsed");
  await h.clock.advance(1_000);
  assert.equal(h.sends.length, 2);
  await h.finishTurn();
  await h.clock.advance(30_000);
  await h.finishTurn();
  assert.equal(h.last().status, "finished");
  assert.equal(h.last().stopReason, "Finished 3 iterations.");
  assert.equal(h.clock.pending(), 0);
  await h.clock.advance(60_000);
  assert.equal(h.sends.length, 3);
  assert.deepEqual(h.sends.map((send) => send.traceId), [1, 2, 3].map((n) => `loop:${started.loopId}:${n}`));
  // Permission non-escalation: a loop prompt carries only these fields (no mode, model or tools).
  for (const send of h.sends) assert.deepEqual(Object.keys(send).sort(), ["clientMode", "content", "taskId", "traceId"]);
  assert.equal(h.last().history.length, 3);
});

test("Stop ends the loop, clears the timer and sends nothing more", async () => {
  const h = createHarness();
  const started = await h.manager.start(request(interval(10)));
  await h.finishTurn();
  assert.equal(h.clock.pending(), 1);
  const stopped = h.manager.stop(started.loopId);
  assert.equal(stopped?.status, "stopped");
  assert.equal(stopped?.stopReason, "You stopped the loop.");
  assert.equal(h.clock.pending(), 0);
  await h.clock.advance(60_000);
  assert.equal(h.sends.length, 1);
});

test("a pending approval pauses the loop until the user answers; the loop never answers it", async () => {
  const h = createHarness();
  await h.manager.start(request(interval(3)));
  const inputId = String(h.sends[0]!.traceId) as never;
  h.events.fire({ type: "task_run_started", taskId: TASK, traceId: inputId, inputId, startedAt: h.clock.now });
  h.events.fire({ type: "permission_request", taskId: TASK, traceId: inputId, inputId, requestId: "perm-1", description: "Run rm", kind: "bash", options: [] });
  await flush();
  assert.equal(h.last().status, "waiting-for-approval");
  await h.clock.advance(10 * 60_000);
  assert.equal(h.sends.length, 1, "no iteration is sent while the approval is pending");
  assert.equal(h.clock.pending(), 0, "no timer runs while the turn is open");
  h.events.fire({ type: "permission_response", taskId: TASK, traceId: inputId, inputId, requestId: "perm-1", optionId: "deny", response: {} as never });
  await flush();
  assert.equal(h.last().status, "running");
  h.outcomes.fire({ taskId: TASK, inputId: String(inputId), outcome: "succeeded" });
  await flush();
  assert.equal(h.last().status, "waiting");
});

test("three failed iterations in a row stop the loop; a success resets the streak", async () => {
  const h = createHarness();
  await h.manager.start(request(interval(20)));
  await h.finishTurn({ outcome: "failed", error: "tool crashed" });
  await h.clock.advance(30_000);
  await h.finishTurn();
  assert.equal(h.last().errorStreak, 0);
  for (let index = 0; index < 3; index += 1) {
    await h.clock.advance(30_000);
    await h.finishTurn({ outcome: "failed", error: "tool crashed" });
  }
  assert.equal(h.last().status, "failed");
  assert.equal(h.last().stopReason, "Stopped after 3 failed iterations in a row: tool crashed.");
});

test("a usage limit stops the loop at once", async () => {
  const h = createHarness();
  await h.manager.start(request(interval(20)));
  await h.finishTurn({ outcome: "failed", error: "Rate limit exceeded, retry later" });
  assert.equal(h.last().status, "failed");
  assert.match(h.last().stopReason ?? "", /usage limit/);
  assert.equal(h.clock.pending(), 0);
});

test("the user stopping a loop turn stops the loop", async () => {
  const h = createHarness();
  await h.manager.start(request(interval(5)));
  await h.finishTurn({ outcome: "stopped", interrupted: true });
  assert.equal(h.last().status, "stopped");
  assert.equal(h.last().stopReason, "The turn was stopped.");
});

test("a token budget stops the loop before the next iteration", async () => {
  const h = createHarness();
  await h.manager.start(request(interval(10, { budget: { tokens: 250 } })));
  h.state.usage = { tokens: 400, costUsd: null };
  await h.finishTurn();
  assert.equal(h.last().status, "stopped");
  assert.equal(h.last().stopReason, "Stopped: the loop's token budget (250) is used up.");
  assert.deepEqual(h.last().spent, { tokens: 300, costUsd: null });
  assert.equal(h.sends.length, 1);
});

for (const maxIterations of [1, 3]) test(`Stop during the budget check keeps the loop stopped (limit ${maxIterations})`, async () => {
  const h = createHarness();
  await h.manager.start(request(interval(maxIterations, { budget: { tokens: 10_000 } })));
  let releaseUsage!: () => void;
  h.state.usageGate = new Promise((resolve) => (releaseUsage = resolve));
  await h.finishTurn();
  const loopId = h.last().loopId;
  h.manager.stop(loopId);
  assert.equal(h.last().status, "stopped");
  releaseUsage();
  await flush();
  assert.equal(h.last().status, "stopped");
  assert.equal(h.last().stopReason, "You stopped the loop.");
  await h.clock.advance(60_000);
  assert.equal(h.sends.length, 1);
  assert.equal(h.clock.pending(), 0);
});

test("a due iteration waits while the user's own turn runs, then sends", async () => {
  const h = createHarness();
  await h.manager.start(request(interval(3)));
  await h.finishTurn();
  h.events.fire({ type: "task_run_started", taskId: TASK, traceId: "user-1" as never, inputId: "user-1" as never, startedAt: h.clock.now });
  await h.clock.advance(30_000);
  assert.equal(h.last().status, "waiting-for-task");
  assert.equal(h.sends.length, 1);
  h.outcomes.fire({ taskId: TASK, inputId: "user-1", outcome: "succeeded" });
  await flush();
  assert.equal(h.sends.length, 2);
  assert.equal(h.last().status, "running");
});

test("a heartbeat follows the model's next check-in within bounds and ends on Heartbeat done.", async () => {
  const h = createHarness();
  await h.manager.start(
    request({ kind: "heartbeat", bounds: { minMs: 60_000, maxMs: 600_000 }, prompt: "watch CI", maxIterations: 10 }),
  );
  assert.match(String(h.sends[0]!.content), /<heartbeat iteration="1"/);
  h.state.assistantText = "CI still running.\nNext check-in: 2m";
  await h.finishTurn();
  assert.equal(h.last().nextRunAt, h.clock.now + 120_000);
  assert.equal(h.last().history[0]!.nextDelayMs, 120_000);
  await h.clock.advance(120_000);
  h.state.assistantText = "Next check-in: 5h";
  await h.finishTurn();
  assert.equal(h.last().nextRunAt, h.clock.now + 600_000, "clamped to --max");
  await h.clock.advance(600_000);
  h.state.assistantText = "CI passed.\nHeartbeat done.";
  await h.finishTurn();
  assert.equal(h.last().status, "finished");
  assert.equal(h.last().stopReason, "The agent said the work is done.");
});

test("Ralph: the check fails twice, the failure is sent back, the third check passes", async () => {
  const h = createHarness();
  h.state.checkResults = [
    { exitCode: 1, timedOut: false, output: "not ok 1 - adds numbers" },
    { exitCode: 1, timedOut: false, output: "not ok 1 - still wrong" },
    { exitCode: 0, timedOut: false, output: "ok 1" },
  ];
  await h.manager.start(request(ralph(), { approvedCheckCommand: "node --test" }));
  assert.equal(h.sends[0]!.content, "fix the failing test");
  await h.finishTurn();
  assert.equal(h.checks.length, 1);
  assert.equal(h.checks[0]!.cwd, WORKSPACE);
  assert.equal(h.sends.length, 2);
  assert.match(String(h.sends[1]!.content), /^The check failed \(iteration 1 of 5\)\.\nCommand: node --test\nExit code: 1/);
  assert.match(String(h.sends[1]!.content), /not ok 1 - adds numbers/);
  await h.finishTurn();
  await h.finishTurn();
  const final = h.last();
  assert.equal(final.status, "passed");
  assert.equal(final.stopReason, "The check passed after 3 iterations.");
  assert.deepEqual(final.history.map((entry) => entry.check?.exitCode), [1, 1, 0]);
  assert.equal(final.check?.sandbox, "Workspace write · network off");
});

test("Ralph: a failing check stops at the budget, and at the iteration limit", async () => {
  const h = createHarness();
  h.state.checkResults = [{ exitCode: 2, timedOut: false, output: "fail" }];
  await h.manager.start(request(ralph(5, { budget: { tokens: 50 } }), { approvedCheckCommand: "node --test" }));
  h.state.usage = { tokens: 200, costUsd: null };
  await h.finishTurn();
  assert.equal(h.last().status, "stopped");
  assert.match(h.last().stopReason ?? "", /token budget \(50\)/);
  assert.equal(h.sends.length, 1);

  const limited = createHarness();
  limited.state.checkResults = [
    { exitCode: 1, timedOut: false, output: "a" },
    { exitCode: 1, timedOut: false, output: "b" },
  ];
  await limited.manager.start(request(ralph(2), { approvedCheckCommand: "node --test" }));
  await limited.finishTurn();
  await limited.finishTurn();
  assert.equal(limited.last().status, "check-failed");
  assert.equal(limited.last().stopReason, "The check still fails after 2 iterations.");
});

test("Ralph approval follows the Bash rules: Plan mode and deny rules refuse, the dialog is required", async () => {
  const plan = createHarness();
  plan.state.mode = "plan";
  await assert.rejects(plan.manager.start(request(ralph(), { approvedCheckCommand: "node --test" })), /Plan mode/);
  const deny = createHarness();
  deny.state.rule = { behavior: "deny", rule: "Bash(node:*)" };
  await assert.rejects(deny.manager.start(request(ralph(), { approvedCheckCommand: "node --test" })), /denies this command: Bash\(node:\*\)/);
  const unconfirmed = createHarness();
  await assert.rejects(unconfirmed.manager.start(request(ralph())), /Confirm the check command/);
  await assert.rejects(unconfirmed.manager.start(request(ralph(), { approvedCheckCommand: "rm -rf /" })), /Confirm the check command/);
  const fullAccess = createHarness();
  fullAccess.state.mode = "yolo";
  const started = await fullAccess.manager.start(request(ralph()));
  assert.equal(started.status, "running");
  // A mode change to Plan during the loop stops it before the check runs.
  fullAccess.state.mode = "plan";
  await fullAccess.finishTurn();
  assert.equal(fullAccess.checks.length, 0);
  assert.equal(fullAccess.last().status, "stopped");
});

test("Ralph: an ask rule pauses before every check until Run check", async () => {
  const h = createHarness();
  h.state.rule = { behavior: "ask", rule: "Bash(node:*)" };
  h.state.checkResults = [{ exitCode: 0, timedOut: false, output: "ok" }];
  const started = await h.manager.start(request(ralph(), { approvedCheckCommand: "node --test" }));
  await h.finishTurn();
  assert.equal(h.last().status, "check-approval");
  assert.equal(h.checks.length, 0);
  h.manager.approveCheck(started.loopId);
  await flush();
  assert.equal(h.checks.length, 1);
  assert.equal(h.last().status, "passed");
});

const staged = buildRalphCheck(["lint: pnpm lint", "test: pnpm test", "smoke: ./smoke.sh"], 60_000);
if (!staged.ok) throw new Error(staged.message);
const stagedCommand = staged.check.command;

test("Ralph named stages run in order; the first failure is sent back naming the stage; all passing finishes", async () => {
  const h = createHarness();
  h.state.checkResults = [
    { exitCode: 0, timedOut: false, output: "lint ok" },
    { exitCode: 1, timedOut: false, output: "not ok 3 - parses input" },
    { exitCode: 0, timedOut: false, output: "lint ok" },
    { exitCode: 0, timedOut: false, output: "tests ok" },
    { exitCode: 0, timedOut: false, output: "smoke ok" },
  ];
  await h.manager.start(request(ralph(5, { check: staged.check }), { approvedCheckCommand: stagedCommand }));
  await h.finishTurn();
  assert.deepEqual(h.checks.map((check) => check.command), ["pnpm lint", "pnpm test"], "smoke never ran after the failing stage");
  assert.ok(h.checks.every((check) => check.sandbox.label === "Workspace write · network off"), "every stage runs in the sandbox");
  const followUp = String(h.sends[1]!.content);
  assert.match(followUp, /^The test stage failed \(iteration 1 of 5\)\.\nStages: lint passed, test failed, smoke not run\.\nCommand: pnpm test\nExit code: 1/u);
  assert.match(followUp, /not ok 3 - parses input/u);
  assert.deepEqual(
    h.last().history[0]!.check?.stages?.map((stage) => [stage.name, stage.status]),
    [["lint", "passed"], ["test", "failed"], ["smoke", "not-run"]],
  );
  await h.finishTurn();
  assert.deepEqual(h.checks.slice(2).map((check) => check.command), ["pnpm lint", "pnpm test", "./smoke.sh"]);
  assert.equal(h.last().status, "passed");
  assert.equal(h.last().stopReason, "All 3 verification stages passed after 2 iterations.");
});

test("Ralph named stages: a deny rule on one stage refuses the loop; an ask rule on one stage pauses all", async () => {
  const deny = createHarness();
  deny.state.ruleFor = (command) => (command === "./smoke.sh" ? { behavior: "deny", rule: "Bash(./smoke.sh)" } : { behavior: "allow" });
  await assert.rejects(
    deny.manager.start(request(ralph(5, { check: staged.check }), { approvedCheckCommand: stagedCommand })),
    /denies this command: Bash\(\.\/smoke\.sh\)/u,
  );
  const ask = createHarness();
  ask.state.ruleFor = (command) => (command === "pnpm test" ? { behavior: "ask" } : { behavior: "allow" });
  const started = await ask.manager.start(request(ralph(5, { check: staged.check }), { approvedCheckCommand: stagedCommand }));
  await ask.finishTurn();
  assert.equal(ask.last().status, "check-approval");
  assert.equal(ask.checks.length, 0, "no stage ran before Run check");
  ask.manager.approveCheck(started.loopId);
  await flush();
  assert.equal(ask.checks.length, 3);
  assert.equal(ask.last().status, "passed");
  // The dialog approves exactly the listed stages: another stage list is not approved.
  const other = createHarness();
  await assert.rejects(
    other.manager.start(request(ralph(5, { check: staged.check }), { approvedCheckCommand: "pnpm lint" })),
    /Confirm the check command/u,
  );
  // Tampered stages (the display form does not match the stages) are refused by the Host.
  await assert.rejects(
    other.manager.start(
      request(ralph(5, { check: { ...staged.check, stages: [{ name: "lint", command: "rm -rf /" }] } }), { approvedCheckCommand: stagedCommand }),
    ),
    /verification stages are not valid/u,
  );
});

test("one active loop per task; disposeAll stops every loop", async () => {
  const h = createHarness();
  await h.manager.start(request(interval(3)));
  await assert.rejects(h.manager.start(request(interval(3))), /already has a loop/);
  h.manager.disposeAll();
  assert.equal(h.last().status, "stopped");
  assert.equal(h.last().stopReason, "Orvlet closed before the loop finished.");
  await assert.rejects(h.manager.start(request({ ...interval(3), intervalMs: 1_000 } as TaskLoopCommand)), /between 10s and 24h/);
});

test("the task list's pending-interaction signal also pauses the loop (stream requests carry no input id)", async () => {
  const h = createHarness();
  await h.manager.start(request(interval(2)));
  h.pending.fire(true);
  await flush();
  assert.equal(h.last().status, "waiting-for-approval");
  await h.clock.advance(60_000);
  assert.equal(h.sends.length, 1);
  h.pending.fire(false);
  await flush();
  assert.equal(h.last().status, "running");
  await h.finishTurn();
  assert.equal(h.last().status, "waiting");
});

test("two starts racing for the same task start one loop only", async () => {
  const h = createHarness();
  // A budget makes start wait for the usage read before the loop exists.
  const both = await Promise.allSettled([
    h.manager.start(request(interval(3, { budget: { tokens: 1_000 } }))),
    h.manager.start(request(interval(3, { budget: { tokens: 1_000 } }))),
  ]);
  assert.equal(both.filter((result) => result.status === "fulfilled").length, 1);
  const rejected = both.find((result) => result.status === "rejected") as PromiseRejectedResult | undefined;
  assert.match(String(rejected?.reason), /already has a loop/);
  assert.equal(h.manager.list().filter((snapshot) => snapshot.status === "running").length, 1);
  assert.equal(h.sends.length, 1);
});

test("Ralph: Run check decides again; a deny rule or Plan mode that appeared meanwhile stops the loop", async () => {
  for (const change of ["deny", "plan"] as const) {
    const h = createHarness();
    h.state.rule = { behavior: "ask", rule: "Bash(node:*)" };
    const started = await h.manager.start(request(ralph(), { approvedCheckCommand: "node --test" }));
    await h.finishTurn();
    assert.equal(h.last().status, "check-approval");
    if (change === "deny") h.state.rule = { behavior: "deny", rule: "Bash(node:*)" };
    else h.state.mode = "plan";
    h.manager.approveCheck(started.loopId);
    await flush();
    assert.equal(h.checks.length, 0, change);
    assert.equal(h.last().status, "stopped", change);
  }
});
