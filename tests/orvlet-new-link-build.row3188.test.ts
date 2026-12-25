// Row 3188: draft links built by the app round-trip through the parser, are capped, carry no permission field, and
// a link's model resolves only to a selectable one.
// Run: pnpm exec tsx --tsconfig packages/shared/tsconfig.json --test tests/orvlet-new-link-build.row3188.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { buildOrvletNewLink, parseOrvletNewLink, ORVLET_NEW_LINK_LIMITS } from "../packages/shared/src/orvlet-new-link.ts";
import { resolveDraftLinkModel, setPendingDraftLinkModel, takePendingDraftLinkModel } from "../packages/ui/src/lib/draftLinkModel.ts";

test("a built draft link parses back to the same prompt, workspace, model and pull request", () => {
  const link = buildOrvletNewLink({ prompt: "Fix the flaky test\nthen run it", workspace: "/Users/me/app", provider: "local", model: "qwen", pr: 12 });
  const parsed = parseOrvletNewLink(new URL(link));
  assert.equal(parsed.ok, true);
  if (parsed.ok) assert.deepEqual({ ...parsed.link, notices: [] }, { kind: "new", prompt: "Fix the flaky test\nthen run it", workspace: "/Users/me/app", provider: "local", model: "qwen", pr: 12, notices: [] });
  assert.doesNotMatch(link, /mode=|permission|yolo/iu);
});

test("a long prompt is capped when the link is built", () => {
  const link = buildOrvletNewLink({ prompt: "x".repeat(ORVLET_NEW_LINK_LIMITS.prompt + 500) });
  const parsed = parseOrvletNewLink(new URL(link));
  assert.equal(parsed.ok && parsed.link.prompt?.length, ORVLET_NEW_LINK_LIMITS.prompt);
});

test("a link's model resolves by provider id or name and model id, case-insensitively; unknown models do not resolve", () => {
  const view = { providers: [{ providerId: "p-local", providerName: "Local Engine", models: [{ modelId: "Qwen3-8B" }] }, { providerId: "p-cloud", providerName: "Cloud", models: [{ modelId: "big" }] }] };
  assert.deepEqual(resolveDraftLinkModel(view, { model: "qwen3-8b" }), { providerId: "p-local", modelId: "Qwen3-8B" });
  assert.deepEqual(resolveDraftLinkModel(view, { provider: "local engine", model: "QWEN3-8B" }), { providerId: "p-local", modelId: "Qwen3-8B" });
  assert.equal(resolveDraftLinkModel(view, { provider: "cloud", model: "qwen3-8b" }), null);
  assert.equal(resolveDraftLinkModel(view, { model: "ghost" }), null);
});

test("a pending link model is taken once for its workspace and expires", () => {
  setPendingDraftLinkModel({ workspacePath: "/a", model: "m" }, 1_000);
  assert.equal(takePendingDraftLinkModel("/b", 1_500), null);
  assert.equal(takePendingDraftLinkModel("/a", 1_500)?.model, "m");
  assert.equal(takePendingDraftLinkModel("/a", 1_600), null);
  setPendingDraftLinkModel({ workspacePath: "/a", model: "m" }, 1_000);
  assert.equal(takePendingDraftLinkModel("/a", 40_000), null);
});
