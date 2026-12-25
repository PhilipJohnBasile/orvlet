// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Verifiable PDF/slide page citations and deterministic chunk anchor metadata
// (specs/hybrid-document-rag.md, ledger row #3278). Strictly local and deterministic.
import { createHash } from "node:crypto";
import { basename } from "node:path";
import type {
  ChunkAnchorMetadata,
  PageSlideCitationClaim,
  VerifiedCitationResult,
} from "@orvlet/shared/knowledge-rag-mcp";
import type { OfficeDocumentKind } from "@orvlet/shared/office-text";
import { chunkText, type KnowledgeTextChunk } from "./knowledgeChunking.js";
import type { StoredKnowledgeChunk, StoredKnowledgeFile } from "./knowledgeStore.js";

export interface AnchoredKnowledgeTextChunk extends KnowledgeTextChunk {
  pageNumber?: number;
  slideNumber?: number;
  charStart: number;
  charEnd: number;
  byteStart: number;
  byteEnd: number;
  contentSha256: string;
}

const STOP_WORDS = new Set([
  "the", "and", "for", "with", "that", "this", "from", "are", "was", "were",
  "have", "has", "had", "not", "but", "you", "your", "into", "onto", "about",
  "page", "slide", "line", "lines", "see", "per",
]);
const VERIFIED_OVERLAP_THRESHOLD = 0.5;
const CITATION_CLAIM_PATTERN =
  /(?:`([^`\n]{1,512})`|((?:\/|~\/)?[A-Za-z0-9_./@+-]+\.(?:pdf|pptx|pptm|docx|md|txt|zim)))\s*(?:,\s*|\(\s*)(?:(page|p\.?|slide)\s*(\d+))(?:\s*,\s*lines?\s*\d+(?:\s*[-–]\s*\d+)?)?\)?(?:\s*[:—-]\s*["“]([^"”\n]{4,400})["”])?/giu;

export function computeChunkContentSha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function normalizeNewlines(text: string): string {
  return text.replace(/\r\n?/gu, "\n");
}

function buildLineOffsets(normalized: string): { charStarts: number[]; byteStarts: number[] } {
  const charStarts: number[] = [];
  const byteStarts: number[] = [];
  let charPos = 0;
  let bytePos = 0;
  for (const line of normalized.split("\n")) {
    charStarts.push(charPos);
    byteStarts.push(bytePos);
    charPos += line.length + 1;
    bytePos += Buffer.byteLength(line, "utf8") + 1;
  }
  return { charStarts, byteStarts };
}

/** Computes exact char/byte offsets and SHA-256 content hashes for chunked text. */
export function computeTextSpanAnchors(
  sourceText: string,
  chunks: readonly KnowledgeTextChunk[],
  location: { pageNumber?: number; slideNumber?: number } = {},
): AnchoredKnowledgeTextChunk[] {
  const normalized = normalizeNewlines(sourceText);
  const { charStarts, byteStarts } = buildLineOffsets(normalized);
  const totalChars = normalized.length;
  const totalBytes = Buffer.byteLength(normalized, "utf8");
  let lastLongLine = -1;
  let longLineOffset = 0;

  return chunks.map((chunk) => {
    const lineIndex = Math.max(0, Math.min(chunk.startLine - 1, charStarts.length - 1));
    let charStart = charStarts[lineIndex] ?? 0;
    let byteStart = byteStarts[lineIndex] ?? 0;
    if (chunk.startLine === chunk.endLine) {
      const searchFrom = chunk.startLine === lastLongLine ? longLineOffset : charStart;
      const found = normalized.indexOf(chunk.text, searchFrom);
      if (found >= charStart) {
        charStart = found;
        byteStart = Buffer.byteLength(normalized.slice(0, charStart), "utf8");
      }
    }
    const charEnd = Math.min(totalChars, charStart + chunk.text.length);
    const byteEnd = Math.min(totalBytes, byteStart + Buffer.byteLength(chunk.text, "utf8"));
    lastLongLine = chunk.startLine === chunk.endLine ? chunk.startLine : -1;
    longLineOffset = charEnd;
    const pageNumber = location.pageNumber ?? chunk.page;
    return {
      ...chunk,
      ...(pageNumber !== undefined ? { page: pageNumber, pageNumber } : {}),
      ...(location.slideNumber !== undefined ? { slideNumber: location.slideNumber } : {}),
      charStart,
      charEnd,
      byteStart,
      byteEnd,
      contentSha256: computeChunkContentSha256(chunk.text),
    };
  });
}

/** Splits `extractPptxText` Markdown (`## Slide N`) into deterministic per-slide sections. */
export function extractPptxSlidesFromMarkdown(
  markdown: string,
): Array<{ slideNumber: number; text: string }> {
  const normalized = normalizeNewlines(markdown);
  const matches = [...normalized.matchAll(/^## Slide (\d+)\s*$/gmu)];
  const slides: Array<{ slideNumber: number; text: string }> = [];
  for (let index = 0; index < matches.length; index += 1) {
    const current = matches[index]!;
    const slideNumber = Number(current[1]);
    if (!Number.isInteger(slideNumber) || slideNumber < 1) continue;
    const start = current.index ?? 0;
    const end = index + 1 < matches.length ? (matches[index + 1]!.index ?? normalized.length) : normalized.length;
    const body = normalized.slice(start, end).trim();
    if (body) slides.push({ slideNumber, text: body });
  }
  return slides;
}

/** Chunks an Office document with per-slide `slideNumber` anchors for PPTX decks. */
export function chunkOfficeDocumentWithAnchors(
  text: string,
  officeKind: OfficeDocumentKind,
): AnchoredKnowledgeTextChunk[] {
  if (officeKind === "pptx") {
    const slides = extractPptxSlidesFromMarkdown(text);
    if (slides.length > 0) {
      return slides.flatMap((slide) =>
        computeTextSpanAnchors(slide.text, chunkText(slide.text, { markdown: true }), {
          slideNumber: slide.slideNumber,
        }),
      );
    }
  }
  return computeTextSpanAnchors(text, chunkText(text, { markdown: true }));
}

function normalizeForMatch(text: string): string {
  return text.normalize("NFKC").toLowerCase().replace(/\s+/gu, " ").trim();
}

function tokenizeSignificant(text: string): string[] {
  const matches = normalizeForMatch(text).match(/[\p{L}\p{N}]+/gu) ?? [];
  return [...new Set(matches.filter((token) => (token.length >= 3 || /^\d+$/u.test(token)) && !STOP_WORDS.has(token)))];
}

function computeOverlapScore(needle: string, chunkTextValue: string): number {
  const normNeedle = normalizeForMatch(needle);
  const normChunk = normalizeForMatch(chunkTextValue);
  if (!normNeedle || !normChunk) return 0;
  if (normChunk.includes(normNeedle)) return 1;
  const needleTokens = tokenizeSignificant(normNeedle);
  if (needleTokens.length === 0) return 0;
  const chunkTokens = new Set(tokenizeSignificant(normChunk));
  let hits = 0;
  for (const token of needleTokens) if (chunkTokens.has(token)) hits += 1;
  return Math.round((hits / needleTokens.length) * 10_000) / 10_000;
}

function buildAnchor(chunk: StoredKnowledgeChunk): ChunkAnchorMetadata {
  const pageNumber = chunk.pageNumber ?? chunk.page;
  return {
    ...(pageNumber !== undefined ? { pageNumber } : {}),
    ...(chunk.slideNumber !== undefined ? { slideNumber: chunk.slideNumber } : {}),
    startLine: chunk.startLine,
    endLine: chunk.endLine,
    charStart: chunk.charStart ?? 0,
    charEnd: chunk.charEnd ?? chunk.text.length,
    byteStart: chunk.byteStart ?? 0,
    byteEnd: chunk.byteEnd ?? Buffer.byteLength(chunk.text, "utf8"),
    contentSha256: chunk.contentSha256 ?? computeChunkContentSha256(chunk.text),
  };
}

function resolveCitedFile(
  claimedPath: string | undefined,
  files: readonly StoredKnowledgeFile[],
): StoredKnowledgeFile | undefined {
  if (!claimedPath) return files.length === 1 ? files[0] : undefined;
  const trimmed = claimedPath.trim();
  const exact = files.find((file) => file.path === trimmed);
  if (exact) return exact;
  const suffix = `/${trimmed.replace(/^\/+/u, "")}`;
  const suffixMatches = files.filter((file) => file.path.endsWith(suffix));
  if (suffixMatches.length === 1) return suffixMatches[0];
  const baseMatches = files.filter((file) => basename(file.path).toLowerCase() === basename(trimmed).toLowerCase());
  return baseMatches.length === 1 ? baseMatches[0] : undefined;
}

function findBestChunkMatch(chunks: readonly StoredKnowledgeChunk[], probeText: string) {
  let best: { chunk: StoredKnowledgeChunk; ordinal: number; score: number } | undefined;
  chunks.forEach((chunk, index) => {
    const score = computeOverlapScore(probeText, chunk.text);
    if (!best || score > best.score) best = { chunk, ordinal: index + 1, score };
  });
  return best;
}

/** Deterministically verifies one PDF/slide page citation claim against indexed chunks. */
export function verifyPageSlideCitation(
  claim: PageSlideCitationClaim,
  indexedFiles: readonly StoredKnowledgeFile[],
): VerifiedCitationResult {
  const claimedPageNumber = claim.pageNumber;
  const claimedSlideNumber = claim.slideNumber;
  const base = {
    ...(claim.path ? { claimedPath: claim.path } : {}),
    ...(claimedPageNumber !== undefined ? { claimedPageNumber } : {}),
    ...(claimedSlideNumber !== undefined ? { claimedSlideNumber } : {}),
  };
  if (claimedPageNumber === undefined && claimedSlideNumber === undefined) {
    return { ...base, status: "unverified_page_claim", overlapScore: 0, detail: "Citation does not specify a page or slide number to verify." };
  }
  const file = resolveCitedFile(claim.path, indexedFiles);
  if (!file) {
    return {
      ...base,
      status: "unverified_page_claim",
      overlapScore: 0,
      detail: claim.path
        ? `Document "${claim.path}" is not present in the indexed collection.`
        : "No unique indexed document matches this page/slide citation.",
    };
  }
  const unit = claimedSlideNumber !== undefined ? "slide" : "page";
  const claimedNumber = claimedSlideNumber ?? claimedPageNumber!;
  const matching = file.chunks
    .map((chunk, index) => ({ chunk, ordinal: index + 1 }))
    .filter(({ chunk }) =>
      claimedSlideNumber !== undefined
        ? chunk.slideNumber === claimedSlideNumber
        : (chunk.pageNumber ?? chunk.page) === claimedPageNumber,
    );
  const probe = (claim.quotedText ?? claim.claimText ?? "").trim();

  if (matching.length === 0) {
    const elsewhere = probe ? findBestChunkMatch(file.chunks, probe) : undefined;
    const found = elsewhere && elsewhere.score >= VERIFIED_OVERLAP_THRESHOLD ? elsewhere : undefined;
    const actualPage = found ? (found.chunk.pageNumber ?? found.chunk.page) : undefined;
    const actualSlide = found?.chunk.slideNumber;
    const hint = actualSlide !== undefined ? ` Matching text was indexed on slide ${actualSlide}.`
      : actualPage !== undefined ? ` Matching text was indexed on page ${actualPage}.` : "";
    return {
      ...base,
      matchedPath: file.path,
      status: "unverified_page_claim",
      ...(actualPage !== undefined ? { actualPageNumber: actualPage } : {}),
      ...(actualSlide !== undefined ? { actualSlideNumber: actualSlide } : {}),
      overlapScore: 0,
      detail: `Unverified ${unit} claim: ${basename(file.path)} has no indexed chunks on ${unit} ${claimedNumber}.${hint}`,
    };
  }

  for (const entry of matching) {
    if (entry.chunk.contentSha256 && entry.chunk.contentSha256 !== computeChunkContentSha256(entry.chunk.text)) {
      return {
        ...base,
        matchedPath: file.path,
        status: "mismatch",
        matchedChunkOrdinal: entry.ordinal,
        overlapScore: 0,
        detail: `Indexed chunk ${entry.ordinal} on ${unit} ${claimedNumber} failed content SHA-256 verification.`,
      };
    }
  }

  if (!probe) {
    const first = matching[0]!;
    return {
      ...base,
      matchedPath: file.path,
      status: "verified",
      matchedChunkOrdinal: first.ordinal,
      anchor: buildAnchor(first.chunk),
      overlapScore: 1,
      detail: `Verified ${unit} ${claimedNumber} in ${basename(file.path)} (chunk ${first.ordinal}).`,
    };
  }

  let bestOnClaimed = matching[0]!;
  let bestScore = computeOverlapScore(probe, bestOnClaimed.chunk.text);
  for (const entry of matching.slice(1)) {
    const score = computeOverlapScore(probe, entry.chunk.text);
    if (score > bestScore) { bestScore = score; bestOnClaimed = entry; }
  }

  const threshold = claim.quotedText ? 0.85 : VERIFIED_OVERLAP_THRESHOLD;
  if (bestScore >= threshold) {
    return {
      ...base,
      matchedPath: file.path,
      status: "verified",
      matchedChunkOrdinal: bestOnClaimed.ordinal,
      anchor: buildAnchor(bestOnClaimed.chunk),
      overlapScore: bestScore,
      detail: `Verified on ${unit} ${claimedNumber} of ${basename(file.path)} (overlap ${Math.round(bestScore * 100)}%).`,
    };
  }

  const elsewhere = findBestChunkMatch(file.chunks, probe);
  const actualPage = elsewhere && elsewhere.score >= VERIFIED_OVERLAP_THRESHOLD ? (elsewhere.chunk.pageNumber ?? elsewhere.chunk.page) : undefined;
  const actualSlide = elsewhere && elsewhere.score >= VERIFIED_OVERLAP_THRESHOLD ? elsewhere.chunk.slideNumber : undefined;
  const hint = actualSlide !== undefined && actualSlide !== claimedSlideNumber ? ` Text actually matches slide ${actualSlide}.`
    : actualPage !== undefined && actualPage !== claimedPageNumber ? ` Text actually matches page ${actualPage}.` : "";
  return {
    ...base,
    matchedPath: file.path,
    status: "mismatch",
    matchedChunkOrdinal: bestOnClaimed.ordinal,
    anchor: buildAnchor(bestOnClaimed.chunk),
    ...(actualPage !== undefined ? { actualPageNumber: actualPage } : {}),
    ...(actualSlide !== undefined ? { actualSlideNumber: actualSlide } : {}),
    overlapScore: bestScore,
    detail: `Citation mismatch: cited text was not found on ${unit} ${claimedNumber} of ${basename(file.path)}.${hint}`,
  };
}

/** Extracts explicit PDF/slide citation claims (and optional quoted excerpts) from assistant text. */
export function extractPageSlideCitationClaims(assistantText: string): PageSlideCitationClaim[] {
  const claims: PageSlideCitationClaim[] = [];
  const seen = new Set<string>();
  for (const match of assistantText.slice(0, 200_000).matchAll(CITATION_CLAIM_PATTERN)) {
    const path = (match[1] ?? match[2] ?? "").trim();
    const kind = (match[3] ?? "").toLowerCase();
    const number = Number(match[4]);
    const quotedText = match[5]?.trim();
    if (!path || !Number.isInteger(number) || number < 1 || number > 10_000) continue;
    const key = `${path}|${kind === "slide" ? "s" : "p"}${number}|${quotedText ?? ""}`;
    if (!seen.has(key)) {
      seen.add(key);
      claims.push({
        rawText: match[0],
        path,
        ...(kind === "slide" ? { slideNumber: number } : { pageNumber: number }),
        ...(quotedText ? { quotedText } : {}),
      });
    }
    if (claims.length >= 64) break;
  }
  return claims;
}

/** Extracts and verifies all PDF/slide citations in an assistant response against indexed files. */
export function verifyAssistantPageCitations(
  assistantText: string,
  indexedFiles: readonly StoredKnowledgeFile[],
): VerifiedCitationResult[] {
  return extractPageSlideCitationClaims(assistantText).map((claim) =>
    verifyPageSlideCitation(claim, indexedFiles),
  );
}
