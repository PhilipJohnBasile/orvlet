// Run with: pnpm exec tsx --test packages/services/test/takeoverAuditStore.row2005.test.ts
// specs/takeover-audit.md: the durable side of the audit and the product wiring points. Real
// temporary files: no model and no browser.
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseTakeoverAuditFile } from "@orvlet/shared/takeover-audit";
import { createTakeoverService } from "../src/takeover/takeoverService.js";
import {
  createTakeoverAuditFileStore,
  takeoverAuditFilePath,
} from "../src/takeover/takeoverAuditStore.js";
import { createTakeoverPanelService, takeoverAuditExportPath } from "../src/takeover/takeoverPanelService.js";

test("a task's audit survives a restart as ordered decisions; control stays with the agent", async () => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-takeover-"));
  try {
    const store = createTakeoverAuditFileStore(root);
    const first = createTakeoverService({ store, now: () => 1_000 });
    await first.ensureLoaded("task-a");
    first.takeControl("task-a", { tool: "mcp__node_repl__js", step: 1 });
    first.recordUserDecision("task-a", { kind: "approve", tool: "mcp__node_repl__js", step: 1 });
    first.handBack("task-a");
    await first.flush();
    const text = await readFile(takeoverAuditFilePath(root, "task-a"), "utf8");
    const parsed = parseTakeoverAuditFile(text);
    assert.ok(parsed && typeof parsed !== "string");
    assert.deepEqual(parsed.entries.map((entry) => entry.kind), ["takeover", "approve", "handback"]);

    const second = createTakeoverService({ store, now: () => 2_000 });
    const restored = await second.ensureLoaded("task-a");
    assert.equal(restored.owner, "agent", "a restart leaves the agent in control");
    assert.deepEqual(restored.audit.map((entry) => entry.kind), ["takeover", "approve", "handback"]);
    assert.equal(restored.audit[1]?.heldBy, "user");
    // A different task is not merged in.
    assert.equal((await second.ensureLoaded("task-b")).audit.length, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("an ask opened while the user holds control records who decided it", async () => {
  const service = createTakeoverService({ now: () => 3_000 });
  const taskKey = "workspace\u0000task-c";
  service.takeControl(taskKey);
  assert.equal(service.state(taskKey).owner, "user");
  const step = service.beginStep(taskKey);
  service.noteApprovalRequest(taskKey, {
    taskKey,
    requestId: "req-1",
    tool: "mcp__node_repl__js",
    step,
    options: [
      { optionId: "allow-once", kind: "allow_once" },
      { optionId: "deny", kind: "deny" },
    ],
  });
  // The panel sees the pending step it can show.
  assert.deepEqual(service.state(taskKey).pendingStep, { tool: "mcp__node_repl__js", step });
  const recorded = service.resolveApproval("req-1", "allow-once");
  assert.deepEqual(recorded, { taskKey, kind: "approve", tool: "mcp__node_repl__js", step });
  assert.equal(service.state(taskKey).audit.at(-1)?.heldBy, "user", "the user held control when deciding");
  assert.equal(service.state(taskKey).pendingStep, undefined);
  // A denial option records a denial; an answered request is not recorded twice.
  service.noteApprovalRequest(taskKey, {
    taskKey,
    requestId: "req-2",
    tool: "computer_use_click",
    step: service.beginStep(taskKey),
    options: [{ optionId: "deny", kind: "deny" }],
  });
  assert.equal(service.resolveApproval("req-2", "deny")?.kind, "deny");
  assert.equal(service.resolveApproval("req-2", "deny"), undefined);
});

test("a held step waits for handback and resumes", async () => {
  const service = createTakeoverService({ now: () => 4_000 });
  service.takeControl("task-d");
  let resumed = false;
  const waiting = service.waitForHandback("task-d").then((outcome) => {
    resumed = true;
    return outcome;
  });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(resumed, false, "the step waits while the user holds control");
  service.handBack("task-d");
  assert.equal(await waiting, "handed-back");
  assert.equal(resumed, true);
  // Handing back while the agent already holds control resolves at once.
  assert.equal(await service.waitForHandback("task-d"), "handed-back");
});

test("the panel service saves the export in the project and replays it, refusing a bad file", async () => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-takeover-panel-"));
  try {
    const service = createTakeoverService({ now: () => 5_000 });
    const panel = createTakeoverPanelService(service);
    const taskKey = "workspace\u0000task-e";
    await panel.takeControl({ taskKey });
    assert.equal((await panel.getState({ taskKey })).owner, "user");
    await panel.handBack({ taskKey });
    const saved = await panel.saveAudit({ taskKey, workspacePath: root, taskId: "task-e" });
    assert.equal(saved.entries, 2);
    assert.equal(saved.path, takeoverAuditExportPath(root, "task-e"));
    const replayed = await panel.replayAudit({ workspacePath: root, taskId: "task-e" });
    assert.equal(replayed.ok, true);
    assert.equal(replayed.ok && replayed.entries.length, 2);
    // A corrupted export is refused with its reason.
    const { writeFile } = await import("node:fs/promises");
    await writeFile(saved.path, "{ not an audit", "utf8");
    const refused = await panel.replayAudit({ workspacePath: root, taskId: "task-e" });
    assert.equal(refused.ok, false);
    assert.match(refused.ok ? "" : refused.reason, /not valid JSON/u);
    // Nothing is invented when no export exists.
    const missing = await panel.replayAudit({ workspacePath: root, taskId: "task-f" });
    assert.equal(missing.ok, false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
