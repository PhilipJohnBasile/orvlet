// Run with: pnpm exec tsx --test packages/services/test/takeoverAudit.row2005.test.ts
// specs/takeover-audit.md: at an approval point the user takes control of the agent's step and
// hands it back; every action decision is recorded, in order, and the gate the agent's steps pass
// through refuses them while the user holds control. Scripted fakes: no model, no real browser —
// the service has no model port and the gate is a plain call.
import assert from "node:assert/strict";
import test from "node:test";
import {
  applyTakeoverEvent,
  createTakeoverState,
  describeAuditEntry,
  parseTakeoverAuditFile,
  TAKEOVER_AUDIT_LIMITS,
} from "@orvlet/shared/takeover-audit";
import { createTakeoverService } from "../src/takeover/takeoverService.js";

const TASK = "task-1";

test("the user takes control at an approval point, the agent's step is held, and handback resumes it", () => {
  const service = createTakeoverService({ now: () => 1_000 });
  // The agent's step reaches the gate while the agent holds control: it proceeds to the approval.
  assert.deepEqual(service.gateStep(TASK, { tool: "mcp__node_repl__js", step: 3 }), { action: "proceed" });

  // The user takes control with the approval still open.
  const taken = service.takeControl(TASK, { tool: "mcp__node_repl__js", step: 3 }, "I will log in myself");
  assert.equal(taken.owner, "user");
  assert.deepEqual(taken.pendingStep, { tool: "mcp__node_repl__js", step: 3 });

  // The agent's next step is held, not run and not asked of the user.
  const held = service.gateStep(TASK, { tool: "computer_use_click", step: 4 });
  assert.equal(held.action, "held");
  assert.match(held.reason, /waits until you hand control back/u);

  // The user decides the open approval themselves; the audit records who decided.
  const decided = service.recordUserDecision(TASK, { kind: "deny", tool: "mcp__node_repl__js", step: 3, note: "wrong site" });
  assert.equal(decided.audit.at(-1)?.kind, "deny");
  assert.equal(decided.audit.at(-1)?.heldBy, "user");

  const back = service.handBack(TASK, "done");
  assert.equal(back.owner, "agent");
  assert.equal(back.pendingStep, undefined);
  assert.deepEqual(service.gateStep(TASK, { tool: "computer_use_click", step: 4 }), { action: "proceed" });
  assert.deepEqual(
    service.describeAudit(TASK).map((line) => line.replace(/^\d+\./u, "")),
    [" You took control (step 3) — I will log in myself", " You denied mcp__node_repl__js (step 3) — wrong site", " You handed control back — done"],
  );
});

test("a decision already in the audit is replayable; takeover and handback are idempotent", () => {
  const service = createTakeoverService({ now: () => 2_000 });
  service.recordUserDecision(TASK, { kind: "approve", tool: "computer_use_click", step: 2 });
  const verdict = service.gateStep(TASK, { tool: "computer_use_click", step: 2 });
  assert.equal(verdict.action, "replayable");
  assert.match(verdict.reason, /Replay that decision or ask again/u);
  // A different step or tool is not covered by the recorded decision.
  assert.deepEqual(service.gateStep(TASK, { tool: "computer_use_click", step: 3 }), { action: "proceed" });
  // Replaying records its own entry, so the audit shows the replay happened.
  service.recordReplay(TASK, { tool: "computer_use_click", step: 2 }, "replayed instead of asking");
  assert.equal(service.state(TASK).audit.at(-1)?.kind, "replay");
  // Takeover while the user already holds control changes nothing; handback while the agent holds
  // does nothing. Each is recorded exactly once per actual change.
  service.takeControl(TASK);
  const afterTakeover = service.state(TASK).audit.length;
  service.takeControl(TASK);
  assert.equal(service.state(TASK).audit.length, afterTakeover, "a second takeover is not recorded");
  service.handBack(TASK);
  assert.equal(service.state(TASK).audit.length, afterTakeover + 1, "the handback is recorded");
  const second = service.handBack(TASK);
  assert.equal(second.audit.length, afterTakeover + 1, "a second handback is not recorded");
});

test("the exported audit file is ordered decisions only, and parses back for replay", () => {
  const service = createTakeoverService({ now: () => 3_000 });
  service.takeControl(TASK, { tool: "mcp__node_repl__js", step: 1 });
  service.recordUserDecision(TASK, { kind: "approve", tool: "mcp__node_repl__js", step: 1 });
  service.handBack(TASK);
  const file = service.exportAudit(TASK);
  assert.equal(file.format, "orvlet-takeover-audit");
  assert.deepEqual(file.entries.map((entry) => entry.kind), ["takeover", "approve", "handback"]);
  const parsed = parseTakeoverAuditFile(JSON.stringify(file));
  assert.deepEqual(parsed, file, "the exported file parses back exactly");
});

test("a malformed audit file is refused with a reason", () => {
  assert.equal(typeof parseTakeoverAuditFile("not json"), "string");
  assert.equal(typeof parseTakeoverAuditFile("{}"), "string");
  assert.equal(typeof parseTakeoverAuditFile(JSON.stringify({ format: "orvlet-takeover-audit", version: 2, entries: [] })), "string");
  const outOfOrder = JSON.stringify({
    format: "orvlet-takeover-audit",
    version: 1,
    entries: [
      { seq: 2, at: 1, kind: "approve", heldBy: "user" },
      { seq: 1, at: 1, kind: "takeover", heldBy: "user" },
    ],
  });
  assert.match(String(parseTakeoverAuditFile(outOfOrder)), /ordered action decision/u);
  const badKind = JSON.stringify({ format: "orvlet-takeover-audit", version: 1, entries: [{ seq: 1, at: 1, kind: "execute", heldBy: "user" }] });
  assert.equal(typeof parseTakeoverAuditFile(badKind), "string");
});

test("sessions are per task; entries and text are bounded", () => {
  const service = createTakeoverService({ now: () => 4_000 });
  service.takeControl("a");
  assert.equal(service.state("a").owner, "user");
  assert.equal(service.state("b").owner, "agent");
  // Long notes and tool ids are stored shortened, never as-is.
  const long = "x".repeat(TAKEOVER_AUDIT_LIMITS.textChars + 50);
  service.recordUserDecision("a", { kind: "deny", tool: long, note: long });
  const entry = service.state("a").audit.at(-1);
  assert.equal(entry?.tool?.length, TAKEOVER_AUDIT_LIMITS.textChars);
  assert.equal(entry?.note?.length, TAKEOVER_AUDIT_LIMITS.textChars);
  // The oldest entries fall off once the cap is passed.
  let state = createTakeoverState();
  for (let index = 0; index < TAKEOVER_AUDIT_LIMITS.entries + 25; index += 1) {
    state = applyTakeoverEvent(state, { type: "deny", tool: "t", step: index }, index);
  }
  assert.equal(state.audit.length, TAKEOVER_AUDIT_LIMITS.entries);
  assert.equal(state.audit[0]?.step, 25, "the oldest fell off");
  assert.match(describeAuditEntry(state.audit[0]!), /^26\./u);
});
