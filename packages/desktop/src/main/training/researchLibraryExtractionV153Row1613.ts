/**
 * Stored-copy PDF text extraction for the research library (specs/model-lab-research-library.md):
 * best-effort, admission-time only. A missing helper or a failed extraction yields an honest status
 * and never blocks admission; the bounded text is written next to the stored PDF copy.
 */
import { writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  RESEARCH_PAPER_MAX_TEXT_CHARS,
  type ResearchPaper,
} from "@orvlet/shared/train-and-export";
import type { ResearchPdfTextExtractor } from "./researchLibraryV153Row1613.js";

export async function extractStoredPdfText(
  extractor: ResearchPdfTextExtractor | undefined,
  pdfPath: string,
  signal?: AbortSignal,
): Promise<ResearchPaper["extraction"]> {
  if (!extractor)
    return {
      status: "unavailable",
      method: "pdf-text",
      reason: "PDF text extraction is unavailable in this build.",
      chars: 0,
      truncated: false,
    };
  try {
    const result = await extractor(pdfPath, signal);
    const joined = result.pages.map((page) => page.text).join("\n\n");
    const truncated = joined.length > RESEARCH_PAPER_MAX_TEXT_CHARS;
    const text = truncated ? joined.slice(0, RESEARCH_PAPER_MAX_TEXT_CHARS) : joined;
    await writeFile(join(resolve(pdfPath, ".."), "text.txt"), text, { flag: "wx", mode: 0o600 });
    return { status: "ok", method: "pdf-text", chars: text.length, truncated };
  } catch (error) {
    return {
      status: "failed",
      method: "pdf-text",
      reason: (error instanceof Error ? error.message : "Text extraction failed.").slice(0, 500),
      chars: 0,
      truncated: false,
    };
  }
}
