import assert from "node:assert/strict";
import { test } from "node:test";
import { toHelperRequest } from "../packages/desktop/src/main/computerUse/computerUseController.ts";

// The native helper decodes every batch action as `{method, params}` (Protocol.swift `BatchAction`).
// Flat action fields reached the helper without their params, so a real batch click failed with
// "Pass element_index or both x and y" while fake-helper tests passed
// (tests/computer-use-real-menus-zoom-batch.test.ts is the real-helper counterpart).
test("a batch reaches the helper with each action's fields under params", () => {
  const request = toHelperRequest({
    method: "batch",
    app: "TextEdit",
    actions: [
      { method: "click", x: 12, y: 34 },
      { method: "typeText", text: "hi" },
      { method: "selectMenuItem", path: ["File", "Save"] },
      { method: "wait", seconds: 0.5 },
    ],
  });
  assert.deepEqual(request, {
    method: "batch",
    params: {
      app: "TextEdit",
      actions: [
        { method: "click", params: { x: 12, y: 34 } },
        { method: "typeText", params: { text: "hi" } },
        { method: "selectMenuItem", params: { path: ["File", "Save"] } },
        { method: "wait", params: { seconds: 0.5 } },
      ],
    },
  });
});

test("other commands keep their flat params", () => {
  assert.deepEqual(toHelperRequest({ method: "click", app: "TextEdit", x: 1, y: 2 }), {
    method: "click",
    params: { app: "TextEdit", x: 1, y: 2 },
  });
});
