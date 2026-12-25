// SPDX-License-Identifier: Apache-2.0
// Row 3453 YOLO latch (specs/dec-2026-audit-council-upgrades.md): while an unattended turn runs,
// the mode command, the Full access grant, a guide intent and a live config update cannot raise
// the task to Full access. Lowering the mode and interactive turns are unchanged.
import assert from "node:assert/strict";
import test from "node:test";
import { CoreErrorType } from "@orvlet/contracts";
import { evaluateUnattendedModeRaise, isFullAccessPermissionMode } from "@orvlet/shared/dec2026-audit-hardening";
import { applyRuntimeExecutionState } from "../src/runtime/execution-state.ts";
import { updateConfig } from "../src/runtime/methods/config.ts";
import { grantPermissionFullAccess } from "../src/runtime/permission-full-access.ts";
import {
  resolveRegularTurnUnattendedOrigin,
  withoutUnattendedModeRaise,
} from "../src/runtime/unattended-mode-latch.ts";

type Origin = "human-interactive" | "routine-cron" | "remote-bridge" | "subagent";
const UNATTENDED: readonly Origin[] = ["routine-cron", "remote-bridge", "subagent"];

function fakeRuntime(origin: Origin | undefined, mode = "build") {
  const events: unknown[] = [];
  const warnings: Array<{ message: string; meta: unknown }> = [];
  const runtime = {
    sessionId: "latch-session",
    config: { mode, planEnabled: false } as Record<string, unknown>,
    activeTurn: origin ? { unattendedOrigin: origin } : undefined,
    permissionFullAccessPending: false,
    pendingInputReservations: new Map(),
    pendingInputDrains: undefined,
    sessionPersisted: false,
    sessionStore: { commitPermissionFullAccess: async () => undefined },
    logger: { warn: (message: string, meta: unknown) => warnings.push({ message, meta }) },
    createEvent: (type: string, payload: unknown) => ({ type, payload }),
    appendEvent: async (event: unknown) => {
      events.push(event);
    },
  };
  return { runtime: runtime as never, config: runtime.config, events, warnings };
}

function assertLatched(error: unknown, origin: Origin): true {
  const record = error as { type?: string; message?: string; context?: { ruleId?: string } };
  assert.equal(record.type, CoreErrorType.PermissionDenied);
  assert.match(record.message ?? "", new RegExp(`Unattended turn \\(${origin}\\) cannot switch on Full access`, "u"));
  assert.equal(record.context?.ruleId, "unattended_turn.capability_lock");
  return true;
}

test("row 3453: shared evaluateUnattendedModeRaise refuses only a raise into yolo or turbo from an unattended origin", () => {
  assert.equal(isFullAccessPermissionMode("yolo"), true);
  assert.equal(isFullAccessPermissionMode("turbo"), true);
  assert.equal(isFullAccessPermissionMode("build"), false);
  for (const origin of UNATTENDED) {
    assert.equal(evaluateUnattendedModeRaise(origin, { from: "build", to: "yolo" }).allowed, false);
    assert.equal(evaluateUnattendedModeRaise(origin, { from: "edit", to: "turbo" }).allowed, false);
    assert.equal(evaluateUnattendedModeRaise(origin, { from: "yolo", to: "build" }).allowed, true);
    assert.equal(evaluateUnattendedModeRaise(origin, { from: "yolo", to: "turbo" }).allowed, true);
    assert.equal(evaluateUnattendedModeRaise(origin, { from: "build", to: "plan" }).allowed, true);
  }
  assert.equal(evaluateUnattendedModeRaise("human-interactive", { from: "build", to: "yolo" }).allowed, true);
});

test("row 3453: the mode command (applyRuntimeExecutionState) cannot raise an unattended turn to Full access", async () => {
  for (const origin of UNATTENDED) {
    for (const target of ["yolo", "turbo"]) {
      const fake = fakeRuntime(origin);
      await assert.rejects(applyRuntimeExecutionState(fake.runtime, { mode: target }, { source: "tool" }), (error) => assertLatched(error, origin));
      assert.equal(fake.config.mode, "build");
      assert.deepEqual(fake.events, []);
    }
    const lowering = fakeRuntime(origin, "yolo");
    await applyRuntimeExecutionState(lowering.runtime, { mode: "build" }, { source: "command" });
    assert.equal(lowering.config.mode, "build");
    const plan = fakeRuntime(origin);
    await applyRuntimeExecutionState(plan.runtime, { planEnabled: true }, { source: "tool" });
    assert.equal(plan.config.planEnabled, true);
  }
  for (const idle of [fakeRuntime(undefined), fakeRuntime("human-interactive")]) {
    await applyRuntimeExecutionState(idle.runtime, { mode: "yolo" }, { source: "command" });
    assert.equal(idle.config.mode, "yolo");
  }
});

test("row 3453: the Full access grant is refused during an unattended turn", async () => {
  for (const origin of UNATTENDED) {
    const fake = fakeRuntime(origin);
    await assert.rejects(grantPermissionFullAccess.call(fake.runtime, "interaction-1"), (error) => assertLatched(error, origin));
    assert.equal(fake.config.mode, "build");
  }
});

test("row 3453: a guide or steer intent loses its Full access raise during an unattended turn, and keeps it otherwise", () => {
  for (const origin of UNATTENDED) {
    const fake = fakeRuntime(origin);
    const kept = withoutUnattendedModeRaise(fake.runtime, { mode: "yolo", model: "m" } as { mode?: string; model: string });
    assert.deepEqual(kept, { model: "m" });
    assert.equal(fake.warnings.length, 1);
    assert.deepEqual(withoutUnattendedModeRaise(fake.runtime, { mode: "edit" }), { mode: "edit" });
  }
  const interactive = fakeRuntime("human-interactive");
  assert.deepEqual(withoutUnattendedModeRaise(interactive.runtime, { mode: "yolo" }), { mode: "yolo" });
});

test("row 3453: a live config update keeps the mode during an unattended turn and logs a warning", () => {
  for (const origin of UNATTENDED) {
    const fake = fakeRuntime(origin);
    updateConfig.call(fake.runtime, { mode: "turbo", planEnabled: true });
    assert.equal(fake.config.mode, "build");
    assert.equal(fake.config.planEnabled, true, "the rest of the patch still applies");
    assert.match(fake.warnings[0]?.message ?? "", /cannot switch on Full access/u);
  }
  const idle = fakeRuntime(undefined);
  updateConfig.call(idle.runtime, { mode: "yolo" });
  assert.equal(idle.config.mode, "yolo");
});

test("row 3453: regular turns resolve their unattended origin from start options and runtime scope", () => {
  const plain = { config: {} } as never;
  assert.equal(resolveRegularTurnUnattendedOrigin(plain, undefined), "human-interactive");
  assert.equal(resolveRegularTurnUnattendedOrigin(plain, { turnOrigin: "remote-bridge" }), "remote-bridge");
  assert.equal(resolveRegularTurnUnattendedOrigin(plain, { automationId: "auto-1" }), "routine-cron");
  assert.equal(resolveRegularTurnUnattendedOrigin(plain, { queryId: "automation-abc" }), "routine-cron");
  assert.equal(resolveRegularTurnUnattendedOrigin({ config: { taskType: "subagent_child" } } as never, {}), "subagent");
  assert.equal(resolveRegularTurnUnattendedOrigin({ config: { subagentContext: { parentSessionId: "p" } } } as never, {}), "subagent");
});
