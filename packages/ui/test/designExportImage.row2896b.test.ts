import assert from "node:assert/strict";
import test from "node:test";
import { checkDesignExportBytes, designPdfName, designPdfPageSize, designPngName, designPngSize, isDesignExportScale } from "@orvlet/shared/design-export-image";

test("scales are 1, 2 or 3 only", () => {
  assert.ok([1, 2, 3].every(isDesignExportScale));
  assert.ok(![0, 4, "2", 1.5, null].some(isDesignExportScale));
});
test("names and sizes", () => {
  assert.equal(designPngName("design/home page.html", 1), "home page.png");
  assert.equal(designPngName("design/a.html", 3), "a@3x.png");
  assert.equal(designPdfName("design/a/b:c.html"), "b-c.pdf");
  assert.deepEqual(designPngSize(390, 844, 2), { width: 780, height: 1688 });
  assert.deepEqual(designPdfPageSize(960, 480), { width: 10, height: 5 });
});
test("byte checks", () => {
  const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2]);
  const pdf = new TextEncoder().encode("%PDF-1.4 body");
  assert.equal(checkDesignExportBytes("png", png), null);
  assert.equal(checkDesignExportBytes("pdf", pdf), null);
  assert.match(checkDesignExportBytes("png", pdf) ?? "", /not a PNG/u);
  assert.match(checkDesignExportBytes("pdf", png) ?? "", /not a PDF/u);
  assert.match(checkDesignExportBytes("png", new Uint8Array(3 * 1024 * 1024).fill(0).map((_, i) => png[i] ?? 0)) ?? "", /2 MB/u);
});
