// The Images panel canvas request (row 1283; specs/orvlet-engine-image-editing.md, "Images panel canvas").
import assert from "node:assert/strict";
import test from "node:test";
import { engineImageGenerateRequestSchema } from "../packages/shared/src/engine-images.ts";

const base = { requestId: crypto.randomUUID(), prompt: "a red apple" };

test("generateEngineImage accepts a canvas edit and keeps text-to-image unchanged", () => {
  assert.ok(engineImageGenerateRequestSchema.safeParse(base).success);
  assert.ok(engineImageGenerateRequestSchema.safeParse({ ...base, sourcePng: "iVBOR", maskPng: "iVBOR", strength: 0.75 }).success);
  assert.ok(engineImageGenerateRequestSchema.safeParse({ ...base, sourcePng: "iVBOR" }).success);
});

test("a mask or strength without a source, bad strength, or unknown fields are refused", () => {
  assert.equal(engineImageGenerateRequestSchema.safeParse({ ...base, maskPng: "iVBOR" }).success, false);
  assert.equal(engineImageGenerateRequestSchema.safeParse({ ...base, strength: 0.5 }).success, false);
  assert.equal(engineImageGenerateRequestSchema.safeParse({ ...base, sourcePng: "iVBOR", strength: 0 }).success, false);
  assert.equal(engineImageGenerateRequestSchema.safeParse({ ...base, sourcePng: "iVBOR", strength: 1.5 }).success, false);
  assert.equal(engineImageGenerateRequestSchema.safeParse({ ...base, sourcePng: "" }).success, false);
  assert.equal(engineImageGenerateRequestSchema.safeParse({ ...base, sourcePath: "/etc/hosts" }).success, false);
  assert.equal(engineImageGenerateRequestSchema.safeParse({ ...base, sourcePng: "x".repeat(34 * 1024 * 1024) }).success, false);
});
