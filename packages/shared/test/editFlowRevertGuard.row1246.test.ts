// SPDX-License-Identifier: Apache-2.0
// Row 1246, specs/editor-supercomplete-next-action-preview.md "Revert guard": a predicted step whose
// anchored edit only undoes the developer's own tracked edits is dropped; real next steps are kept.
import assert from "node:assert/strict";
import test from "node:test";
import {
  buildEditFlowPrompt,
  dropRevertingEditFlowSteps,
  isRevertOfTrackedEdit,
  renderFileEditDiff,
  type EditFlowStep,
} from "../src/editorEditFlow.js";

const math = {
  path: "src/math.ts",
  diff: renderFileEditDiff(
    "src/math.ts",
    "export function add(a: number, b: number) {\n  return a + b; // total\n}\n",
    "export function add(a: number, b: number) {\n  return a + b; // total // checked\n}\n",
  ),
};
const orders = {
  path: "src/orders.ts",
  diff: renderFileEditDiff(
    "src/orders.ts",
    "export async function fetchOrders(userId: string) {\n  return get(`/orders?user=${userId}`);\n}\n",
    "export async function fetchOrders(accountId: string) {\n  return get(`/orders?user=${userId}`);\n}\n",
  ),
};
const text = {
  path: "src/text.ts",
  diff: renderFileEditDiff(
    "src/text.ts",
    "export const a = 1;\n",
    "export const a = 1;\n\nexport function slugify(value: string) {\n  return value.toLowerCase();\n}\n",
  ),
};

test("the observed Qwen3.5-4B answer that undid the developer's comment edit is dropped", () => {
  const revert: EditFlowStep = {
    title: "Update comments in src/math.ts",
    kind: "edit",
    path: "src/math.ts",
    edit: { original: "  return a + b; // total // checked", replacement: "  return a + b; // total" },
  };
  assert.equal(isRevertOfTrackedEdit(revert, [math]), true);
  const next: EditFlowStep = { title: "Add a test for mul", kind: "test", path: "src/mul.test.ts" };
  assert.deepEqual(dropRevertingEditFlowSteps([revert, next], [math]), [next]);
});

test("renaming a parameter back is dropped; finishing the rename in the body is kept", () => {
  const back: EditFlowStep = {
    title: "Fix parameter name",
    kind: "edit",
    path: "src/orders.ts",
    edit: { original: "export async function fetchOrders(accountId: string) {", replacement: "export async function fetchOrders(userId: string) {" },
  };
  const forward: EditFlowStep = {
    title: "Use accountId in the body",
    kind: "edit",
    path: "src/orders.ts",
    edit: { original: "  return get(`/orders?user=${userId}`);", replacement: "  return get(`/orders?user=${accountId}`);" },
  };
  assert.equal(isRevertOfTrackedEdit(back, [orders]), true);
  assert.equal(isRevertOfTrackedEdit(forward, [orders]), false);
  assert.deepEqual(dropRevertingEditFlowSteps([back, forward], [orders]), [forward]);
});

test("deleting the function the developer just wrote is a revert; changing it is not", () => {
  const deletion: EditFlowStep = {
    title: "Remove slugify",
    kind: "edit",
    path: "src/text.ts",
    edit: { original: "export function slugify(value: string) {\n  return value.toLowerCase();\n}\n", replacement: "" },
  };
  const improvement: EditFlowStep = {
    title: "Trim before lowercasing",
    kind: "edit",
    path: "src/text.ts",
    edit: { original: "  return value.toLowerCase();", replacement: "  return value.trim().toLowerCase();" },
  };
  assert.equal(isRevertOfTrackedEdit(deletion, [text]), true);
  assert.equal(isRevertOfTrackedEdit(improvement, [text]), false);
});

test("steps without an anchored edit, other files, guest edits and punctuation-only changes are kept", () => {
  const noEdit: EditFlowStep = { title: "Revert the comment", kind: "edit", path: "src/math.ts", preview: "return a + b; // total" };
  const otherFile: EditFlowStep = {
    title: "Same text elsewhere",
    kind: "edit",
    path: "src/util.ts",
    edit: { original: "  return a + b; // total // checked", replacement: "  return a + b; // total" },
  };
  const punctuation: EditFlowStep = { title: "Close the block", kind: "edit", path: "src/math.ts", edit: { original: "}", replacement: "};" } };
  assert.equal(isRevertOfTrackedEdit(noEdit, [math]), false);
  assert.equal(isRevertOfTrackedEdit(otherFile, [math]), false);
  assert.equal(isRevertOfTrackedEdit(punctuation, [math]), false);
  const guestRevert: EditFlowStep = {
    title: "Undo the guest's comment",
    kind: "edit",
    path: "src/math.ts",
    edit: { original: "  return a + b; // total // checked", replacement: "  return a + b; // total" },
  };
  assert.equal(isRevertOfTrackedEdit(guestRevert, [{ ...math, guest: true }]), false);
  // A step without a path is judged against every tracked file.
  const { path: _path, ...pathless } = guestRevert;
  assert.equal(isRevertOfTrackedEdit(pathless, [text, math]), true);
});

test("the prompt presents the edit history as the developer's intent", () => {
  const prompt = buildEditFlowPrompt({ files: [math], dependents: [] });
  assert.match(prompt, /The edits are deliberate/u);
  assert.match(prompt, /Never suggest undoing, reverting or restoring what they changed/u);
});

test("an answer missing only its closing brackets is completed; other damage is not repaired", async () => {
  const { parseEditFlow } = await import("../src/editorEditFlow.js");
  // Observed from Qwen3.5-4B: the final "}" of the object is missing.
  const truncated = '{"intent": "Rename", "steps": [{"title": "Update src/checkout.ts", "kind": "edit", "preview": "a]{"}]';
  assert.deepEqual(parseEditFlow(truncated)?.steps, [{ title: "Update src/checkout.ts", kind: "edit", preview: "a]{" }]);
  assert.equal(parseEditFlow('{"intent": "Rename", "steps": [{"title": "Update'), null, "an unterminated string is not repaired");
  assert.equal(parseEditFlow('{"intent": "Rename", "steps": [{"title": "x"}]]}'), null, "mismatched brackets are not repaired");
  assert.equal(parseEditFlow('{"intent": "Rename", "steps": [{"title": "x"},]'), null, "a trailing comma is not repaired");
});
