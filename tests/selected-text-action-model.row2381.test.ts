// Run with: pnpm exec tsx --test tests/selected-text-action-model.row2381.test.ts
// Row 2381: each saved AI command can pin its own model, used only when that command runs.
import assert from "node:assert/strict";
import test from "node:test";
import {
  resolveSelectedTextActionModel,
  selectedTextAiActionSchema,
  selectedTextAiActionsSchema,
} from "../packages/shared/src/selected-text-ai-actions.ts";

const id = "0b3d3f0e-6f0e-4c0e-9d0e-0b3d3f0e6f0e";
const chat = { providerId: "ollama", modelId: "qwen3:8b" };
const pinned = { providerId: "openai", modelId: "gpt-fast" };

test("an action may carry a pinned model and an unpinned action is unchanged", () => {
  assert.equal(selectedTextAiActionSchema.parse({ id, name: "Rewrite", prompt: "p" }).modelSelection, undefined);
  assert.deepEqual(selectedTextAiActionSchema.parse({ id, name: "Rewrite", prompt: "p", modelSelection: pinned }).modelSelection, pinned);
  assert.throws(() => selectedTextAiActionSchema.parse({ id, name: "Rewrite", prompt: "p", modelSelection: { providerId: "", modelId: "x" } }));
  assert.throws(() => selectedTextAiActionSchema.parse({ id, name: "Rewrite", prompt: "p", extra: 1 }));
  assert.equal(selectedTextAiActionsSchema.parse([{ id, name: "A", prompt: "p", modelSelection: pinned }]).length, 1);
});

test("the pinned model wins for that action only; the workspace model is used otherwise", () => {
  const offered = () => true;
  assert.deepEqual(resolveSelectedTextActionModel({ modelSelection: pinned }, chat, offered), { selection: pinned, pinned: true });
  assert.deepEqual(resolveSelectedTextActionModel({}, chat, offered), { selection: chat, pinned: false });
  assert.equal(resolveSelectedTextActionModel({}, null, offered), undefined);
});

test("a pinned model that is no longer offered falls back to the workspace model and says so", () => {
  const gone = resolveSelectedTextActionModel({ modelSelection: pinned }, chat, () => false);
  assert.deepEqual(gone, { selection: chat, pinned: false, pinnedUnavailable: true });
  assert.equal(resolveSelectedTextActionModel({ modelSelection: pinned }, null, () => false), undefined);
});
