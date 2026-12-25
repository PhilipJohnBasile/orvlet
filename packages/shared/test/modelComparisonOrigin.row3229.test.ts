// Run with: pnpm exec tsx --test packages/shared/test/modelComparisonOrigin.row3229.test.ts
// Row 3229 (specs/multi-ai-chat.md): a Compare or Council started from a conversation persists its
// origin on the stored comparison, keyed by the workspace identity (`workspaceIdentity?.trim() ||
// workspacePath`), so its result can be brought back and never merged with a same-path workspace.
import assert from "node:assert/strict";
import test from "node:test";
import {
  createComparisonParamsSchema,
  modelComparisonSchema,
  toModelComparisonView,
  type ModelComparison,
} from "../src/model-comparisons.ts";
import { resolveWorkspaceKey } from "../src/workspace-key.ts";

const base: ModelComparison = {
  version: 1,
  id: "cmp-row3229",
  title: "About: this conversation",
  mode: "side-by-side",
  models: ["fixture/fixture-model", "fixture/small-model"],
  createdAt: 1,
  updatedAt: 1,
  revision: 0,
  turns: [],
};

test("the stored comparison round-trips its conversation origin", () => {
  const workspaceKey = resolveWorkspaceKey({ workspacePath: "/same/path", workspaceIdentity: " remote:ssh:me@example:22:/repo " });
  assert.equal(workspaceKey, "remote:ssh:me@example:22:/repo", "the identity, trimmed, is the key; the path alone never is");
  const stored = modelComparisonSchema.parse({ ...base, origin: { sessionId: "sess-1", workspaceKey } });
  assert.deepEqual(stored.origin, { sessionId: "sess-1", workspaceKey: "remote:ssh:me@example:22:/repo" });
  assert.deepEqual(toModelComparisonView(stored, false).origin, stored.origin, "the view carries the origin back");
  const samePathLocal = resolveWorkspaceKey({ workspacePath: "/same/path" });
  assert.notEqual(samePathLocal, workspaceKey, "a local workspace at the same path is a different origin");
});

test("create params accept an origin and reject a malformed one; no origin stays valid", () => {
  const ok = createComparisonParamsSchema.safeParse({
    mode: "side-by-side",
    models: base.models,
    origin: { sessionId: "sess-1", workspaceKey: "/same/path" },
  });
  assert.equal(ok.success, true);
  assert.equal(createComparisonParamsSchema.safeParse({ mode: "side-by-side", models: base.models }).success, true);
  assert.equal(
    createComparisonParamsSchema.safeParse({ mode: "side-by-side", models: base.models, origin: { sessionId: "", workspaceKey: "/p" } }).success,
    false,
  );
  assert.equal(modelComparisonSchema.parse(base).origin, undefined, "a comparison from the Compare page has none");
});
