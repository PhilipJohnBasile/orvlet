// Run with: pnpm exec tsx --test packages/services/test/learnedShortcuts.row1981.test.ts
// specs/learned-shortcut-replay.md: the Host service records the resolved steps of a successful
// request and replays them on the exact re-trigger with no model in the path. The replay ports are
// scripted fakes; the "no model" proof is structural — LearnedShortcutReplayPort has no model
// method, and the replay calls only requestStepApproval and runStep, in that order, once per step.
import assert from "node:assert/strict";
import test from "node:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LEARNED_SHORTCUT_LIMITS, type LearnedShortcutStep } from "@orvlet/shared/learned-shortcuts";
import {
  createFileLearnedShortcutStore,
  createInMemoryLearnedShortcutStore,
  createLearnedShortcutService,
  learnedShortcutPath,
  type LearnedShortcutReplayPort,
} from "../src/shortcuts/learnedShortcutService.js";

const WORKSPACE = "/Users/me/project";
const CLICK: LearnedShortcutStep = {
  tool: "computer_use_click",
  input: { app: "Notes", x: 120, y: 40 },
  approvalScope: "once",
};
const TYPE: LearnedShortcutStep = {
  tool: "computer_use_type_text",
  input: { app: "Notes", text: "Order 42 shipped" },
  approvalScope: "project",
};
const GOTO: LearnedShortcutStep = {
  tool: "mcp__node_repl__js",
  input: { code: "await tab.goto('https://example.com/orders')", title: "Orders" },
  approvalScope: "once",
};

/** A scripted fake: scripted approvals per step number, and a journal of everything it was asked. */
function scriptedPort(options: {
  approvals?: Record<number, "allow" | "deny">;
  failures?: Record<number, string>;
}): LearnedShortcutReplayPort & { journal: string[] } {
  const journal: string[] = [];
  return {
    journal,
    async requestStepApproval(step, position) {
      journal.push(`ask:${position.number}:${step.tool}`);
      return options.approvals?.[position.number] ?? "allow";
    },
    async runStep(step, position) {
      journal.push(`run:${position.number}:${step.tool}`);
      const failure = options.failures?.[position.number];
      return failure ? { ok: false, text: failure } : { ok: true, text: `step ${position.number} output` };
    },
  };
}

test("an exact re-trigger replays every step through the approval surface, with no model method anywhere", async () => {
  const service = createLearnedShortcutService({ store: createInMemoryLearnedShortcutStore(), now: () => 1_000 });
  const recorded = await service.record({
    workspaceKey: WORKSPACE,
    request: "  Check the order status  ",
    source: "voice",
    steps: [CLICK, TYPE],
    taskId: "task-9",
  });
  assert.equal(recorded.recorded, true);
  if (!recorded.recorded) return;
  assert.equal(recorded.shortcut.trigger, "Check the order status", "trimmed, nothing else changed");
  assert.equal(recorded.shortcut.steps[1]?.approvalScope, "project");

  const port = scriptedPort({});
  const outcome = await service.replayIfExact("Check the order status", WORKSPACE, port);
  assert.equal(outcome.matched, true);
  if (!outcome.matched) return;
  assert.equal(outcome.completed, true);
  assert.deepEqual(
    outcome.plan.map((step) => `${step.number}:${step.tool}:${step.approvalScope}`),
    ["1:computer_use_click:once", "2:computer_use_type_text:project"],
    "the plan shows what will run before anything runs",
  );
  // Every step asked first, then ran: approvals are preserved, in order, once each.
  assert.deepEqual(port.journal, [
    "ask:1:computer_use_click",
    "run:1:computer_use_click",
    "ask:2:computer_use_type_text",
    "run:2:computer_use_type_text",
  ]);
  assert.deepEqual(
    outcome.steps.map((step) => `${step.number}:${step.status}`),
    ["1:done", "2:done"],
  );
});

test("a near miss is not a re-trigger: it goes to the model as an ordinary request", async () => {
  const service = createLearnedShortcutService({ store: createInMemoryLearnedShortcutStore() });
  await service.record({ workspaceKey: WORKSPACE, request: "Check the order status", source: "desktop", steps: [CLICK] });
  const port = scriptedPort({});
  for (const request of ["check the order status", "Check the order status!", "Check the orders status", ""]) {
    const outcome = await service.replayIfExact(request, WORKSPACE, port);
    assert.equal(outcome.matched, false, `near miss replayed: ${JSON.stringify(request)}`);
  }
  assert.deepEqual(port.journal, [], "nothing was asked or run for a near miss");
});

test("a denied step stops the replay there; later steps never run", async () => {
  const service = createLearnedShortcutService({ store: createInMemoryLearnedShortcutStore() });
  await service.record({ workspaceKey: WORKSPACE, request: "Ship it", source: "desktop", steps: [CLICK, TYPE, GOTO] });
  const port = scriptedPort({ approvals: { 2: "deny" } });
  const outcome = await service.replayIfExact("Ship it", WORKSPACE, port);
  assert.equal(outcome.matched, true);
  if (!outcome.matched) return;
  assert.equal(outcome.completed, false);
  assert.equal(outcome.stoppedAt, 2);
  assert.deepEqual(
    outcome.steps.map((step) => `${step.number}:${step.status}`),
    ["1:done", "2:denied"],
  );
  assert.deepEqual(port.journal, ["ask:1:computer_use_click", "run:1:computer_use_click", "ask:2:computer_use_type_text"]);
});

test("a failed step stops the replay there with its reason", async () => {
  const service = createLearnedShortcutService({ store: createInMemoryLearnedShortcutStore() });
  await service.record({ workspaceKey: WORKSPACE, request: "Ship it", source: "voice", steps: [CLICK, GOTO] });
  const port = scriptedPort({ failures: { 1: "the app quit" } });
  const outcome = await service.replayIfExact("Ship it", WORKSPACE, port);
  assert.equal(outcome.matched, true);
  if (!outcome.matched) return;
  assert.equal(outcome.stoppedAt, 1);
  assert.equal(outcome.steps[0]?.status, "failed");
  assert.equal(outcome.steps[0]?.text, "the app quit");
  assert.deepEqual(port.journal, ["ask:1:computer_use_click", "run:1:computer_use_click"], "step 2 was never asked or run");
});

test("recording the same request text replaces the shortcut; other workspaces are untouched", async () => {
  const store = createInMemoryLearnedShortcutStore();
  const service = createLearnedShortcutService({ store, now: () => 5 });
  await service.record({ workspaceKey: WORKSPACE, request: "Same", source: "voice", steps: [CLICK] });
  const second = await service.record({ workspaceKey: WORKSPACE, request: "Same", source: "desktop", steps: [GOTO] });
  assert.equal(second.recorded, true);
  if (!second.recorded) return;
  assert.equal(second.replaced, true);
  assert.deepEqual((await service.list(WORKSPACE)).map((shortcut) => shortcut.steps[0]?.tool), ["mcp__node_repl__js"]);
  await service.record({ workspaceKey: "/Users/me/other", request: "Same", source: "voice", steps: [CLICK] });
  assert.deepEqual((await service.list("/Users/me/other")).map((shortcut) => shortcut.steps[0]?.tool), ["computer_use_click"]);
});

test("validation refuses empty, oversized and malformed recordings", async () => {
  const service = createLearnedShortcutService({ store: createInMemoryLearnedShortcutStore() });
  const empty = await service.record({ workspaceKey: WORKSPACE, request: "   ", source: "voice", steps: [CLICK] });
  assert.equal(empty.recorded, false);
  const long = await service.record({
    workspaceKey: WORKSPACE,
    request: "x".repeat(LEARNED_SHORTCUT_LIMITS.triggerChars + 1),
    source: "voice",
    steps: [CLICK],
  });
  assert.equal(long.recorded, false);
  const noSteps = await service.record({ workspaceKey: WORKSPACE, request: "A request", source: "voice", steps: [] });
  assert.equal(noSteps.recorded, false);
  const tooMany = await service.record({
    workspaceKey: WORKSPACE,
    request: "A request",
    source: "voice",
    steps: Array.from({ length: LEARNED_SHORTCUT_LIMITS.steps + 1 }, (_, index) => ({ ...CLICK, input: { ...CLICK.input, n: index } })),
  });
  assert.equal(tooMany.recorded, false);
  assert.deepEqual(await service.list(WORKSPACE), []);
});

test("forget removes one shortcut by id and reports a miss", async () => {
  const service = createLearnedShortcutService({ store: createInMemoryLearnedShortcutStore() });
  const first = await service.record({ workspaceKey: WORKSPACE, request: "One", source: "voice", steps: [CLICK] });
  await service.record({ workspaceKey: WORKSPACE, request: "Two", source: "voice", steps: [GOTO] });
  assert.ok(first.recorded);
  if (!first.recorded) return;
  assert.equal(await service.forget(WORKSPACE, first.shortcut.id), true);
  assert.equal(await service.forget(WORKSPACE, "no-such-id"), false);
  assert.deepEqual((await service.list(WORKSPACE)).map((shortcut) => shortcut.trigger), ["Two"]);
});

test("the file store round-trips through .orvlet/learned-shortcuts.json and survives a corrupt file", async () => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-shortcuts-"));
  try {
    const store = createFileLearnedShortcutStore(() => root);
    const service = createLearnedShortcutService({ store });
    await service.record({ workspaceKey: WORKSPACE, request: "Persist me", source: "voice", steps: [CLICK, TYPE] });
    const text = await readFile(learnedShortcutPath(root), "utf8");
    const parsed = JSON.parse(text) as Array<{ trigger: string }>;
    assert.deepEqual(parsed.map((shortcut) => shortcut.trigger), ["Persist me"]);
    // A fresh service over the same file finds the shortcut again.
    const fresh = createLearnedShortcutService({ store: createFileLearnedShortcutStore(() => root) });
    const outcome = await fresh.replayIfExact("Persist me", WORKSPACE, scriptedPort({}));
    assert.equal(outcome.matched, true);
    // A corrupt file is an empty store, not a crash.
    const corruptRoot = await mkdtemp(join(tmpdir(), "orvlet-shortcuts-corrupt-"));
    try {
      await mkdir(join(corruptRoot, ".orvlet"), { recursive: true });
      await writeFile(learnedShortcutPath(corruptRoot), "not json", "utf8");
      const corrupt = createLearnedShortcutService({ store: createFileLearnedShortcutStore(() => corruptRoot) });
      assert.deepEqual(await corrupt.list(WORKSPACE), []);
    } finally {
      await rm(corruptRoot, { recursive: true, force: true });
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
