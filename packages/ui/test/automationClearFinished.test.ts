// Run with: node --import tsx --test packages/ui/test/automationClearFinished.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { selectFinishedAutomations } from "../src/settings/automationClearFinished.js";

type Row = Parameters<typeof selectFinishedAutomations>[0][number] & { id: string };
const row = (id: string, lifecycleStatus: string, enabled = true) =>
  ({ id, lifecycleStatus, enabled }) as unknown as Row;

test("selects completed and failed, keeps running and paused", () => {
  const rows = [
    row("a", "active"),
    row("b", "completed"),
    row("c", "failed"),
    row("d", "paused"),
    row("e", "active", false),
  ];
  assert.deepEqual(selectFinishedAutomations(rows).map((r) => (r as Row).id), ["b", "c"]);
});

test("empty and all-running lists select nothing", () => {
  assert.equal(selectFinishedAutomations([]).length, 0);
  assert.equal(selectFinishedAutomations([row("a", "active")]).length, 0);
});
