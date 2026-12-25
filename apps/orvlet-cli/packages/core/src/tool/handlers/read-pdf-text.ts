// PDF text for the Read tool (specs/document-reading.md, "PDF text"): models without PDF input get
// extracted text in reading order, one `--- Page N ---` marker per page, instead of raw bytes.
// The bundled `orvlet-pdf-text` helper does the extraction (PDFKit text layer, reading-order glyph
// layout, Vision OCR for pages without a text layer); knowledge collections use the same helper.
import { execFile } from "node:child_process";
import { access } from "node:fs/promises";
import { constants } from "node:fs";
import { PDF_TEXT_HELPER_PATH_ENV } from "@orvlet/shared";
import {
  CoreErrorType,
  createCoreError,
  type ReadTextOutput,
} from "@orvlet/contracts";
import { estimateTokens } from "../../context/utils.js";
import { resolveReadMaxOutputTokens } from "./read-text.js";

const PDF_TEXT_TIMEOUT_MS = 120_000;
const PDF_TEXT_MAX_OUTPUT_BYTES = 64 * 1024 * 1024;

export interface PdfTextPage {
  page: number;
  text: string;
  method: "text" | "ocr" | "empty";
}

export interface PdfTextResult {
  pageCount: number;
  pages: PdfTextPage[];
}

/** Resolves the helper Main hands to the Host; absent in a plain CLI without the desktop assets. */
export async function resolvePdfTextHelper(
  env: NodeJS.ProcessEnv = process.env,
): Promise<string | undefined> {
  const candidate = env[PDF_TEXT_HELPER_PATH_ENV]?.trim();
  if (!candidate) return undefined;
  try {
    await access(candidate, constants.X_OK);
    return candidate;
  } catch {
    return undefined;
  }
}

export async function extractPdfText(
  helperPath: string,
  filePath: string,
  signal: AbortSignal,
): Promise<PdfTextResult> {
  return await new Promise((resolvePromise, reject) => {
    execFile(
      helperPath,
      [filePath, "--reading-order"],
      {
        timeout: PDF_TEXT_TIMEOUT_MS,
        maxBuffer: PDF_TEXT_MAX_OUTPUT_BYTES,
        encoding: "utf8",
        signal,
        windowsHide: true,
      },
      (error, stdout) => {
        if (signal.aborted) {
          reject(signal.reason instanceof Error ? signal.reason : new Error("PDF text extraction was cancelled."));
          return;
        }
        const parsed = parseHelperOutput(stdout);
        if (!parsed) {
          reject(
            createCoreError(
              CoreErrorType.ToolExecutionFailed,
              error
                ? `PDF text extraction failed: ${error.message}`
                : "PDF text extraction returned no text.",
              {
                recoverable: true,
                context: { code: "read_pdf_text_failed", filePath },
              },
            ),
          );
          return;
        }
        resolvePromise(parsed);
      },
    );
  });
}

function parseHelperOutput(stdout: string): PdfTextResult | undefined {
  const line = String(stdout).trim().split("\n").at(-1);
  if (!line) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (record.ok === false) return undefined;
  if (record.ok !== true || typeof record.pageCount !== "number" || !Array.isArray(record.pages)) {
    return undefined;
  }
  const pages = record.pages.flatMap((candidate): PdfTextPage[] => {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) return [];
    const page = candidate as Record<string, unknown>;
    if (typeof page.page !== "number" || typeof page.text !== "string") return [];
    const method = page.method === "ocr" || page.method === "empty" ? page.method : "text";
    return [{ page: page.page, text: page.text, method }];
  });
  return { pageCount: record.pageCount, pages };
}

/** `--- Page N ---` before every page, including empty ones, so the model can cite pages. */
export function formatPdfTextForModel(result: PdfTextResult): string {
  return result.pages
    .map((page) => {
      const text = page.text.trim();
      return text ? `--- Page ${page.page} ---\n${text}` : `--- Page ${page.page} ---`;
    })
    .join("\n\n");
}

export async function readPdfTextForModel(input: {
  contextWindow?: number;
  filePath: string;
  signal: AbortSignal;
}): Promise<ReadTextOutput> {
  const helper = await resolvePdfTextHelper();
  if (!helper) {
    throw createCoreError(
      CoreErrorType.ConfigurationError,
      "PDF text extraction is not available in this Orvlet build, so this model cannot read the PDF. Open the file in a PDF viewer, or use a model that accepts PDF input.",
      {
        recoverable: true,
        context: { code: "read_pdf_text_unavailable", filePath: input.filePath },
      },
    );
  }
  const text = formatPdfTextForModel(await extractPdfText(helper, input.filePath, input.signal));
  const maxOutputTokens = resolveReadMaxOutputTokens(input.contextWindow);
  const tokenCount = estimateTokens(text);
  const lines = text.split("\n");
  if (tokenCount > maxOutputTokens) {
    if (input.contextWindow !== undefined && input.contextWindow <= 16_384) {
      const budget = Math.max(250, Math.floor(maxOutputTokens * 0.85));
      let selected = lines;
      while (selected.length > 1 && estimateTokens(selected.join("\n")) > budget) {
        selected = selected.slice(0, Math.max(1, Math.floor(selected.length * 0.8)));
      }
      return {
        type: "text",
        filePath: input.filePath,
        content: selected.join("\n"),
        numLines: selected.length,
        startLine: 1,
        totalLines: lines.length,
        truncated: true,
        truncatedByTokenCap: true,
        partialViewNotice: `The PDF text (${tokenCount} estimated tokens) exceeds the small-window Read limit (${maxOutputTokens}). Showing lines 1-${selected.length} of ${lines.length}.`,
      };
    }
    throw createCoreError(
      CoreErrorType.ToolExecutionFailed,
      `The PDF text is too large to read at once (${tokenCount} estimated tokens, limit ${maxOutputTokens}). Read specific pages from the PDF in a viewer, or ask for a narrower part.`,
      {
        recoverable: true,
        context: { code: "read_pdf_text_too_large", filePath: input.filePath },
      },
    );
  }
  return {
    type: "text",
    filePath: input.filePath,
    content: text,
    numLines: lines.length,
    startLine: 1,
    totalLines: lines.length,
  };
}
