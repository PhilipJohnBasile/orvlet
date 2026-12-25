// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/hook-merge-reason.test.ts
// specs/hooks.md, "Output": when several PreToolUse hooks answer, the strictest decision wins and
// the reason is the winning decision's, so a later allow never replaces an earlier deny's reason.
import assert from "node:assert/strict";
import test from "node:test";
import { HookPermissionDecision } from "@orvlet/contracts";
import { mergeHookRunResult } from "../src/hooks/output.ts";
import type { HookRunResult } from "../src/hooks/types.ts";

const answer = (permissionBehavior: HookPermissionDecision, reason: string): HookRunResult => ({
  additionalContexts: [],
  permissionBehavior,
  hookPermissionDecisionReason: reason,
});

test("a later allow does not replace the reason of an earlier deny", () => {
  const target: HookRunResult = { additionalContexts: [] };
  mergeHookRunResult(target, answer(HookPermissionDecision.Deny, "no edits"));
  mergeHookRunResult(target, answer(HookPermissionDecision.Allow, "host says yes"));
  assert.equal(target.permissionBehavior, HookPermissionDecision.Deny);
  assert.equal(target.hookPermissionDecisionReason, "no edits");
});

test("a later deny replaces the reason of an earlier allow, and equal decisions keep the last reason", () => {
  const target: HookRunResult = { additionalContexts: [] };
  mergeHookRunResult(target, answer(HookPermissionDecision.Allow, "host says yes"));
  mergeHookRunResult(target, answer(HookPermissionDecision.Deny, "no edits"));
  assert.equal(target.hookPermissionDecisionReason, "no edits");
  mergeHookRunResult(target, answer(HookPermissionDecision.Deny, "also no"));
  assert.equal(target.hookPermissionDecisionReason, "also no");
});

test("a defer outranks an allow and keeps its reason", () => {
  const target: HookRunResult = { additionalContexts: [] };
  mergeHookRunResult(target, answer(HookPermissionDecision.Defer, "a person decides"));
  mergeHookRunResult(target, answer(HookPermissionDecision.Allow, "host says yes"));
  assert.equal(target.permissionBehavior, HookPermissionDecision.Defer);
  assert.equal(target.hookPermissionDecisionReason, "a person decides");
});
