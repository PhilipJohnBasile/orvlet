import assert from "node:assert/strict";
import test from "node:test";
import { modelKindLabel } from "../src/settings/model-library/modelKind.js";

test("library model kinds read as labels", () => {
  assert.equal(modelKindLabel("chat"), "Chat");
  assert.equal(modelKindLabel("embedding"), "Embedding");
  assert.equal(modelKindLabel("image"), "Image");
  assert.equal(modelKindLabel("image-control"), "Image control");
  assert.equal(modelKindLabel("unsupported"), "Not supported");
  assert.equal(modelKindLabel("future-kind"), "future-kind");
});

test("only chat models carry the Decisions badge", async () => {
  const { modelAnswersDecisions } = await import("../src/settings/model-library/modelKind.js");
  assert.equal(modelAnswersDecisions("chat"), true);
  for (const kind of ["embedding", "image", "image-control", "unsupported"]) assert.equal(modelAnswersDecisions(kind), false);
});
