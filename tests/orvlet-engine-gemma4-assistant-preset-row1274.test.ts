// Gemma 4 assistant MTP settings (row 1274): the shared preset and load-option schemas carry
// `mtpAssistant` only together with an MTP depth (specs/orvlet-engine-gemma4-mtp-v153-row-1274.md).
import assert from "node:assert/strict";
import test from "node:test";
import {
  mtpAssistantIssues, orvletEngineLoadOptionsSchema, orvletEnginePresetSchema,
} from "../packages/shared/src/orvlet-engine-runtime.ts";
import { hostOrvletEngineRequestSchema } from "../packages/shared/src/orvlet-engine.ts";

test("a preset names the assistant only with a depth and a different model", () => {
  assert.equal(orvletEnginePresetSchema.safeParse({ model: "orvlet/t", mtpDepth: 1, mtpAssistant: "orvlet/a" }).success, true);
  const noDepth = orvletEnginePresetSchema.safeParse({ model: "orvlet/t", mtpAssistant: "orvlet/a" });
  assert.equal(noDepth.success, false);
  assert.match(JSON.stringify(noDepth.error?.issues), /needs an MTP depth/);
  const sameModel = orvletEnginePresetSchema.safeParse({ model: "orvlet/t", mtpDepth: 2, mtpAssistant: "orvlet/t" });
  assert.equal(sameModel.success, false);
  assert.equal(orvletEnginePresetSchema.safeParse({ model: "orvlet/t", mtpDepth: 1, mtpAssistant: "" }).success, false);
  assert.deepEqual(mtpAssistantIssues({ model: "orvlet/t", mtpDepth: 1 }), []);
  assert.deepEqual(mtpAssistantIssues({ mtpAssistant: "orvlet/a" }), ["An MTP assistant needs an MTP depth."]);
});

test("load options and the host load request carry the assistant", () => {
  assert.equal(orvletEngineLoadOptionsSchema.safeParse({ mtpDepth: 3, mtpAssistant: "orvlet/a" }).success, true);
  assert.equal(orvletEngineLoadOptionsSchema.safeParse({ mtpAssistant: "orvlet/a" }).success, false);
  const request = hostOrvletEngineRequestSchema.safeParse({
    type: "orvlet-engine-request", requestId: "6f1d2c3e-4b5a-4c6d-8e7f-9a0b1c2d3e4f", operation: "load",
    model: "orvlet/t", mtpDepth: 1, mtpAssistant: "orvlet/a",
  });
  assert.equal(request.success, true, JSON.stringify(request.error?.issues));
});
