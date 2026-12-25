// Run with: pnpm exec tsx --test packages/ui/test/runOnSettle.row3183.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import type { SettleDecision } from "@orvlet/shared/workspace-settle";
import { newlySettledKeys } from "../src/WorkspaceSidebar/runOnSettleModel.ts";

const decision = (settled: boolean) => ({ settled }) as SettleDecision;

test("only a move from live to settled counts; the first derivation and already-settled workspaces never fire", () => {
  const now = new Map([["a", decision(true)], ["b", decision(false)], ["c", decision(true)]]);
  assert.deepEqual(newlySettledKeys(null, now), [], "the first derivation after start-up only records the state");
  assert.deepEqual(newlySettledKeys(new Map([["a", false], ["b", false], ["c", true]]), now), ["a"], "a moved; c was already settled; b is live");
  assert.deepEqual(newlySettledKeys(new Map([["a", true], ["b", false], ["c", true]]), now), [], "nothing moved");
  assert.deepEqual(newlySettledKeys(new Map(), now), [], "a workspace seen for the first time is not a move");
  assert.deepEqual(newlySettledKeys(new Map([["a", true]]), new Map([["a", decision(false)]])), [], "settled to live never fires");
});
