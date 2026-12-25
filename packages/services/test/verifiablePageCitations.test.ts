// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Tests for verifiable PDF/slide page citations and chunk anchors (specs/hybrid-document-rag.md, #3278).
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { chunkText } from "../src/knowledge/knowledgeChunking.js";
import type { StoredKnowledgeFile } from "../src/knowledge/knowledgeStore.js";
import {
  chunkOfficeDocumentWithAnchors,
  computeChunkContentSha256,
  computeTextSpanAnchors,
  verifyAssistantPageCitations,
  verifyPageSlideCitation,
} from "../src/knowledge/verifiablePageCitations.js";

function buildPdfFixture(): StoredKnowledgeFile {
  const page1Text = "Section 1: Overview\nThe orbital pump operates at 420 kPa nominal pressure.";
  const page2Text = "Section 2: Emergency Shutdown\nEngage valve V-19 when core temperature exceeds 85°C.";
  const chunks = [
    ...computeTextSpanAnchors(page1Text, chunkText(page1Text, { page: 1 }), { pageNumber: 1 }),
    ...computeTextSpanAnchors(page2Text, chunkText(page2Text, { page: 2 }), { pageNumber: 2 }),
  ];
  return {
    path: "/docs/reactor-manual.pdf",
    size: 4096,
    mtimeMs: 1_700_000_000_000,
    sha256: "a".repeat(64),
    kind: "pdf",
    pageCount: 2,
    ocrPages: 0,
    chunks,
  };
}

function buildPptxFixture(): StoredKnowledgeFile {
  const pptxMarkdown = [
    "## Slide 1",
    "",
    "Q4 Revenue Summary",
    "Gross margin reached 68.4% across all regional hubs.",
    "",
    "## Slide 2",
    "",
    "Infrastructure Roadmap",
    "Migrate storage clusters to NVMe RAID-10 before April.",
  ].join("\n");
  const chunks = chunkOfficeDocumentWithAnchors(pptxMarkdown, "pptx");
  return {
    path: "/decks/q4-review.pptx",
    size: 8192,
    mtimeMs: 1_700_000_000_000,
    sha256: "b".repeat(64),
    kind: "office",
    chunks,
  };
}

describe("Verifiable PDF and slide page citations (#3278)", () => {
  test("computes deterministic char/byte offsets and SHA-256 hashes including multibyte UTF-8", () => {
    const text = "Line 1: café\nLine 2: temperature 85°C limit";
    const anchored = computeTextSpanAnchors(text, chunkText(text, { page: 3 }), { pageNumber: 3 });
    assert.equal(anchored.length, 1);
    const first = anchored[0]!;
    assert.equal(first.pageNumber, 3);
    assert.equal(first.charStart, 0);
    assert.equal(first.charEnd, text.length);
    assert.equal(first.byteStart, 0);
    assert.equal(first.byteEnd, Buffer.byteLength(text, "utf8"));
    assert.ok(first.byteEnd > first.charEnd, "UTF-8 byte span accounts for multi-byte characters");
    assert.equal(first.contentSha256, computeChunkContentSha256(first.text));
  });

  test("verifies exact PDF page and PPTX slide matches with deterministic anchor metadata", () => {
    const pdf = buildPdfFixture();
    const pptx = buildPptxFixture();

    const pdfResult = verifyPageSlideCitation(
      {
        path: "/docs/reactor-manual.pdf",
        pageNumber: 2,
        quotedText: "Engage valve V-19 when core temperature exceeds 85°C.",
      },
      [pdf, pptx],
    );
    assert.equal(pdfResult.status, "verified");
    assert.equal(pdfResult.matchedPath, "/docs/reactor-manual.pdf");
    assert.equal(pdfResult.anchor?.pageNumber, 2);
    assert.equal(pdfResult.overlapScore, 1);

    const slideResult = verifyPageSlideCitation(
      {
        path: "q4-review.pptx",
        slideNumber: 2,
        quotedText: "Migrate storage clusters to NVMe RAID-10 before April.",
      },
      [pdf, pptx],
    );
    assert.equal(slideResult.status, "verified");
    assert.equal(slideResult.anchor?.slideNumber, 2);
    assert.equal(slideResult.overlapScore, 1);
  });

  test("flags hallucinated PDF page and slide numbers as unverified_page_claim with actual location hint", () => {
    const pdf = buildPdfFixture();
    const pptx = buildPptxFixture();

    const hallucinatedPage = verifyPageSlideCitation(
      {
        path: "/docs/reactor-manual.pdf",
        pageNumber: 9,
        quotedText: "Engage valve V-19 when core temperature exceeds 85°C.",
      },
      [pdf],
    );
    assert.equal(hallucinatedPage.status, "unverified_page_claim");
    assert.equal(hallucinatedPage.actualPageNumber, 2);
    assert.match(hallucinatedPage.detail, /no indexed chunks on page 9/u);
    assert.match(hallucinatedPage.detail, /page 2/u);

    const hallucinatedSlide = verifyPageSlideCitation(
      {
        path: "/decks/q4-review.pptx",
        slideNumber: 7,
      },
      [pptx],
    );
    assert.equal(hallucinatedSlide.status, "unverified_page_claim");
    assert.match(hallucinatedSlide.detail, /no indexed chunks on slide 7/u);
  });

  test("flags wrong-page citations and tampered chunk hashes as mismatch", () => {
    const pdf = buildPdfFixture();
    const wrongPage = verifyPageSlideCitation(
      {
        path: "/docs/reactor-manual.pdf",
        pageNumber: 1,
        quotedText: "Engage valve V-19 when core temperature exceeds 85°C.",
      },
      [pdf],
    );
    assert.equal(wrongPage.status, "mismatch");
    assert.equal(wrongPage.actualPageNumber, 2);
    assert.match(wrongPage.detail, /actually matches page 2/u);

    const tamperedPdf: StoredKnowledgeFile = {
      ...pdf,
      chunks: pdf.chunks.map((chunk, idx) =>
        idx === 0 ? { ...chunk, contentSha256: "0".repeat(64) } : chunk,
      ),
    };
    const tamperedResult = verifyPageSlideCitation(
      { path: "/docs/reactor-manual.pdf", pageNumber: 1 },
      [tamperedPdf],
    );
    assert.equal(tamperedResult.status, "mismatch");
    assert.match(tamperedResult.detail, /SHA-256/u);
  });

  test("extracts and verifies mixed citations from an assistant response", () => {
    const files = [buildPdfFixture(), buildPptxFixture()];
    const assistant = [
      'Nominal pressure is documented in /docs/reactor-manual.pdf, page 1: "The orbital pump operates at 420 kPa nominal pressure."',
      'Fake limit in /docs/reactor-manual.pdf, page 14: "Shut down at 200°C."',
      'Roadmap item in /decks/q4-review.pptx, slide 1: "Migrate storage clusters to NVMe RAID-10 before April."',
    ].join("\n");
    const verdicts = verifyAssistantPageCitations(assistant, files);
    assert.equal(verdicts.length, 3);
    assert.equal(verdicts[0]!.status, "verified");
    assert.equal(verdicts[1]!.status, "unverified_page_claim");
    assert.equal(verdicts[2]!.status, "mismatch");
    assert.equal(verdicts[2]!.actualSlideNumber, 2);
  });
});
