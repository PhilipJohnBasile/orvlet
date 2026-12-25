import assert from "node:assert/strict";
import test from "node:test";
import { OfficeArchive, extractOfficeDocumentText } from "@orvlet/shared/office-text";
import { buildDesignPptx, designPptxName, designPptxSlideFromMarkdown } from "@orvlet/shared/design-export-pptx";

test("slide Markdown becomes a title and body paragraphs", () => {
  const slide = designPptxSlideFromMarkdown("# Costs & <risks>\n\n- **Cloud** spend\n- [Docs](http://x)\n\n```\ncode line\n```", 2);
  assert.equal(slide.title, "Costs & <risks>");
  assert.deepEqual(slide.body, ["• Cloud spend", "• Docs", "code line"]);
  assert.equal(designPptxSlideFromMarkdown("", 4).title, "Slide 5");
  assert.equal(designPptxName("design/Q3 plan.slides.md"), "Q3 plan.pptx");
});

test("the written pptx is re-read by the repo's pptx reader with real text", () => {
  const bytes = buildDesignPptx([
    designPptxSlideFromMarkdown("# Welcome\nHello & goodbye", 0),
    designPptxSlideFromMarkdown("# Costs\n- one\n- two <b>", 1),
  ]);
  assert.equal(String.fromCharCode(bytes[0]!, bytes[1]!), "PK");
  const text = extractOfficeDocumentText(bytes, "pptx");
  for (const expected of ["Welcome", "Hello & goodbye", "Costs", "• one", "• two <b>"]) assert.ok(text.includes(expected), `${expected} in ${text}`);
  assert.ok(text.indexOf("Welcome") < text.indexOf("Costs"));
  assert.ok(new OfficeArchive(bytes));
});
