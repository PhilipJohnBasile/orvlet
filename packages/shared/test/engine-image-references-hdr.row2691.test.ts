// Run with: pnpm exec tsx --test packages/shared/test/engine-image-references-hdr.row2691.test.ts
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { randomUUID } from "node:crypto";
import {
  engineImageEntrySchema,
  engineImageGenerateRequestSchema,
  engineImageHdrSchema,
  engineImageReferenceSelectionSchema,
} from "../src/engine-images.js";

const base = { requestId: randomUUID(), prompt: "a fox" };
const reference = () => ({ imageId: randomUUID() });

describe("reference images and HDR output of the Images panel (row 2691)", () => {
  it("accepts one to four references, each once, with a weight from 0 to 2", () => {
    const one = reference();
    assert.ok(engineImageGenerateRequestSchema.safeParse({ ...base, references: [one] }).success);
    assert.ok(engineImageGenerateRequestSchema.safeParse({ ...base, references: [{ ...one, weight: 0.5 }] }).success);
    assert.ok(!engineImageGenerateRequestSchema.safeParse({ ...base, references: [{ ...one, weight: 3 }] }).success);
    assert.ok(!engineImageGenerateRequestSchema.safeParse({ ...base, references: [one, one] }).success);
    assert.ok(!engineImageGenerateRequestSchema.safeParse({ ...base, references: Array.from({ length: 5 }, reference) }).success);
    assert.ok(!engineImageReferenceSelectionSchema.safeParse({ imageId: "not-a-uuid" }).success);
  });

  it("refuses a source image, mask or control next to references", () => {
    const png = "iVBORw0KGgo=";
    assert.ok(!engineImageGenerateRequestSchema.safeParse({ ...base, references: [reference()], sourcePng: png }).success);
    assert.ok(!engineImageGenerateRequestSchema.safeParse({ ...base, references: [reference()], maskPng: png, sourcePng: png }).success);
    assert.ok(
      !engineImageGenerateRequestSchema.safeParse({
        ...base,
        references: [reference()],
        control: { imageId: randomUUID(), type: "edges" },
      }).success,
    );
  });

  it("takes an HDR peak from 203 to 4000 nits", () => {
    assert.ok(engineImageGenerateRequestSchema.safeParse({ ...base, hdr: { peakNits: 1000 } }).success);
    assert.ok(!engineImageHdrSchema.safeParse({ peakNits: 100 }).success);
    assert.ok(!engineImageHdrSchema.safeParse({ peakNits: 4001 }).success);
    assert.ok(!engineImageHdrSchema.safeParse({ peakNits: 1000.5 }).success);
  });

  it("keeps the choices in the image's run metadata", () => {
    const entry = {
      id: "image-20261102-120000-0123abcd.png",
      createdAt: 1_700_000_000_000,
      bytes: 1024,
      references: [{ name: "shot-a.png", width: 512, height: 512, weight: 0.75 }],
      hdr: { peakNits: 1000 },
    };
    assert.deepEqual(engineImageEntrySchema.parse(entry), entry);
    assert.ok(!engineImageEntrySchema.safeParse({ ...entry, hdr: { peakNits: 9999 } }).success);
    assert.ok(!engineImageEntrySchema.safeParse({ ...entry, references: [{ name: "a.png" }] }).success);
  });
});
