// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Rendered UI tests for CitationVerificationBadge (specs/hybrid-document-rag.md, #3278).
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { JSDOM } from "jsdom";
import type { VerifiedCitationResult } from "@orvlet/shared/knowledge-rag-mcp";
import {
  CitationVerificationBadge,
  CitationVerificationList,
} from "../src/knowledge/CitationVerificationBadge.js";

const require = createRequire(import.meta.url);
const axeSource: string = (require("axe-core") as { source: string }).source;

const VERIFIED: VerifiedCitationResult = {
  status: "verified",
  claimedPath: "/docs/manual.pdf",
  matchedPath: "/docs/manual.pdf",
  claimedPageNumber: 2,
  matchedChunkOrdinal: 2,
  anchor: {
    pageNumber: 2,
    startLine: 1,
    endLine: 4,
    charStart: 0,
    charEnd: 74,
    byteStart: 0,
    byteEnd: 76,
    contentSha256: "a".repeat(64),
  },
  overlapScore: 1,
  detail: "Verified on page 2 of manual.pdf (overlap 100%).",
};

const UNVERIFIED: VerifiedCitationResult = {
  status: "unverified_page_claim",
  claimedPath: "/docs/manual.pdf",
  matchedPath: "/docs/manual.pdf",
  claimedPageNumber: 9,
  actualPageNumber: 2,
  overlapScore: 0,
  detail: "Unverified page claim: manual.pdf has no indexed chunks on page 9.",
};

const MISMATCH: VerifiedCitationResult = {
  status: "mismatch",
  claimedPath: "/decks/roadmap.pptx",
  matchedPath: "/decks/roadmap.pptx",
  claimedSlideNumber: 1,
  actualSlideNumber: 2,
  overlapScore: 0.1,
  detail: "Citation mismatch: cited text was not found on slide 1 of roadmap.pptx. Text actually matches slide 2.",
};

test("CitationVerificationBadge renders verified, unverified_page_claim, and mismatch states with semantic text", () => {
  const verifiedHtml = renderToStaticMarkup(createElement(CitationVerificationBadge, { result: VERIFIED, showDetail: true }));
  assert.match(verifiedHtml, /Verified/u);
  assert.match(verifiedHtml, /page 2/u);
  assert.match(verifiedHtml, /\[0–74\]/u);
  assert.match(verifiedHtml, /data-status="verified"/u);

  const unverifiedHtml = renderToStaticMarkup(createElement(CitationVerificationBadge, { result: UNVERIFIED, showDetail: true }));
  assert.match(unverifiedHtml, /Unverified page claim/u);
  assert.match(unverifiedHtml, /data-status="unverified_page_claim"/u);

  const mismatchHtml = renderToStaticMarkup(createElement(CitationVerificationBadge, { result: MISMATCH, showDetail: true }));
  assert.match(mismatchHtml, /Citation mismatch/u);
  assert.match(mismatchHtml, /slide 2/u);
  assert.match(mismatchHtml, /data-status="mismatch"/u);
});

test("CitationVerificationList passes axe-core accessibility checks", async () => {
  const html = renderToStaticMarkup(
    createElement(CitationVerificationList, { results: [VERIFIED, UNVERIFIED, MISMATCH] }),
  );
  const dom = new JSDOM(`<!doctype html><html lang="en"><body><main>${html}</main></body></html>`, {
    runScripts: "dangerously",
  });
  try {
    dom.window.eval(axeSource);
    const axe = (dom.window as unknown as { axe: { run: (node: unknown) => Promise<{ violations: unknown[] }> } }).axe;
    const report = await axe.run(dom.window.document.body);
    assert.deepEqual([...report.violations], []);
  } finally {
    dom.window.close();
  }
});
