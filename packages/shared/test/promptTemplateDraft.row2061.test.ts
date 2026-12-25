// Run with: pnpm exec tsx --tsconfig packages/shared/tsconfig.json --test packages/shared/test/promptTemplateDraft.row2061.test.ts
// specs/prompt-template-editor.md: validation, locks, the load-failure guard and suggestions.
import assert from "node:assert/strict";
import test from "node:test";
import {
  buildTemplateConfig,
  suggestArgumentHint,
  suggestTemplateName,
  templateEditorLocks,
  validateTemplateDraft,
  type TemplateDraft,
} from "../src/prompt-template-draft.js";

const draft = (patch: Partial<TemplateDraft> = {}): TemplateDraft => ({
  name: "review-file",
  scope: "global",
  description: "",
  argumentHint: "",
  body: "Review $1",
  ...patch,
});

test("creating validates the name and the body", () => {
  assert.equal(validateTemplateDraft(draft(), { kind: "create" }).ok, true);
  assert.equal(validateTemplateDraft(draft({ name: "" }), { kind: "create" }).nameError, "length");
  assert.equal(validateTemplateDraft(draft({ name: "has space" }), { kind: "create" }).nameError, "characters");
  assert.equal(validateTemplateDraft(draft({ name: "x".repeat(51) }), { kind: "create" }).nameError, "length");
  assert.equal(validateTemplateDraft(draft({ body: "  " }), { kind: "create" }).bodyError, "required");
  assert.equal(validateTemplateDraft(draft({ body: "x".repeat(20_001) }), { kind: "create" }).bodyError, "tooLong");
});

test("editing locks name and scope and does not revalidate the locked name", () => {
  assert.deepEqual(templateEditorLocks({ kind: "edit", loaded: true }), { nameLocked: true, scopeLocked: true });
  assert.deepEqual(templateEditorLocks({ kind: "create" }), { nameLocked: false, scopeLocked: false });
  assert.equal(validateTemplateDraft(draft({ name: "legacy name" }), { kind: "edit", loaded: true }).ok, true);
});

test("a failed load blocks Save so nothing is overwritten", () => {
  const result = validateTemplateDraft(draft(), { kind: "edit", loaded: false });
  assert.equal(result.ok, false);
  assert.equal(result.blocked, "load-failed");
});

test("the config drops empty optional fields and a leading slash", () => {
  assert.deepEqual(buildTemplateConfig(draft({ name: " /review ", description: "  ", argumentHint: " [f] " })), {
    name: "review",
    prompt: "Review $1",
    argumentHint: "[f]",
  });
});

test("suggestions come from the prompt text", () => {
  assert.equal(suggestTemplateName("Please review the **auth** module, then fix tests"), "please-review-the-auth");
  assert.equal(suggestTemplateName("!!!"), "template");
  assert.equal(suggestArgumentHint("Compare $1 with ${2:-main}"), "[arg1] [arg2]");
  assert.equal(suggestArgumentHint("Do $ARGUMENTS"), "[arguments]");
  assert.equal(suggestArgumentHint("Plain"), "");
});
