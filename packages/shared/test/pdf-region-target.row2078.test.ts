// Run with: pnpm exec tsx --test packages/shared/test/pdf-region-target.row2078.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { buildElementSnapshot } from "../src/element-snapshot.js";
import { buildPdfRegionTarget, describeElementFeedbackItem, elementDocumentKindForPath, elementTargetLabel, resolveElementAnchor, reviewCommentAnchorSchema } from "../src/index.js";

const pdf = (text: string) => new TextEncoder().encode(`%PDF-1.4\n${text}\n%%EOF`);

test("pdf files are element files; the snapshot hashes the bytes and carries a preview", () => {
  assert.equal(elementDocumentKindForPath("/w/Spec.PDF"), "pdf");
  const snapshot = buildElementSnapshot("/w/a.pdf", "pdf", pdf("one"));
  assert.equal(snapshot.kind, "pdf");
  assert.ok(snapshot.pdf?.previewBase64);
  assert.notEqual(snapshot.sha256, buildElementSnapshot("/w/a.pdf", "pdf", pdf("two")).sha256);
});

test("region target is clamped, labelled, validated and resolved against the PDF bytes", () => {
  const snapshot = buildElementSnapshot("/w/a.pdf", "pdf", pdf("one"));
  const target = buildPdfRegionTarget(snapshot, { page: 3, x: 0.1, y: 0.2, w: 0.5, h: 2 });
  assert.equal(target.h, 0.8);
  assert.equal(elementTargetLabel(target), "Page 3 · region 10%,20% 50%×80%");
  const anchor = { kind: "element" as const, path: "/w/a.pdf", documentKind: "pdf" as const, documentSha256: snapshot.sha256, target };
  assert.ok(reviewCommentAnchorSchema.safeParse(anchor).success);
  assert.equal(resolveElementAnchor(anchor, snapshot).state, "current");
  assert.equal(resolveElementAnchor(anchor, buildElementSnapshot("/w/a.pdf", "pdf", pdf("two"))).state, "stale");
  assert.equal(resolveElementAnchor(anchor, null).state, "deleted");
  assert.throws(() => buildPdfRegionTarget(snapshot, { page: 1, x: 1, y: 0, w: 0.5, h: 0.5 }));
  assert.match(describeElementFeedbackItem(1, anchor, "fix"), /Region of page 3/u);
});
