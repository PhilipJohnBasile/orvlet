// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/content-policy-image.row2427.test.ts
// Image input for classification (specs/content-policy-classification.md, row 2427).
import assert from "node:assert/strict";
import test from "node:test";
import {
  buildPolicyDecisionRequest,
  parseContentPolicy,
  policyDecisionRecord,
  validatePolicyContent,
  isPolicyDecisionRecord,
} from "../src/decision/content-policy.ts";
import { validateDecisionRequest } from "../src/decision/decision.ts";

const policy = parseContentPolicy(
  JSON.stringify({
    schema: "orvlet.content-policy/1",
    id: "pics",
    version: "1",
    title: "Pictures",
    instructions: "Label each picture.",
    labels: [
      { id: "cat", description: "A cat." },
      { id: "other", description: "Anything else." },
    ],
  }),
);
const image = { mediaType: "image/png", dataUrl: "data:image/png;base64,iVBORw0KGgo=" };

test("image content is sent as image blocks of the typed decision", () => {
  const request = buildPolicyDecisionRequest(policy, { kind: "image", images: [image] });
  assert.deepEqual(request.images, [image]);
  assert.match(request.context ?? "", /1 attached image/u);
  validateDecisionRequest(request);
});

test("image content needs at least one image; optional text is kept", () => {
  assert.throws(() => validatePolicyContent({ kind: "image", images: [] }), /at least one image/u);
  assert.equal(validatePolicyContent({ kind: "image", images: [image], text: "the cover photo" }), "the cover photo");
});

test("the record counts images and never holds them", () => {
  const record = policyDecisionRecord(
    policy,
    { kind: "image", images: [image] },
    {
      status: "decided",
      choice: { label: "cat", confidence: "high" },
      index: 0,
      model: { providerId: "p", modelId: "m" },
      constrained: true,
    } as never,
  );
  assert.equal(record.content.kind, "image");
  assert.equal(record.content.images, 1);
  assert.equal(isPolicyDecisionRecord(record), true);
  assert.equal(JSON.stringify(record).includes("iVBOR"), false);
});
