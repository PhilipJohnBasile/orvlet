// PDF text for knowledge collections through the bundled `orvlet-pdf-text` helper
// (specs/knowledge-collections.md, "PDF text extraction"). No shell; bounded time and output.
import { execFile } from "node:child_process";
import { access } from "node:fs/promises";
import { constants } from "node:fs";
import { PDF_TEXT_HELPER_PATH_ENV } from "@orvlet/shared";
import { z } from "zod";

const PDF_TIMEOUT_MS = 120_000;
const PDF_MAX_OUTPUT_BYTES = 64 * 1024 * 1024;
export const KNOWLEDGE_PDF_MAX_PAGES = 2_000;
export const KNOWLEDGE_PDF_MAX_OCR_PAGES = 50;

export interface KnowledgePdfPage {
  page: number;
  text: string;
  method: "text" | "ocr" | "empty";
}

export interface KnowledgePdfText {
  pageCount: number;
  pages: KnowledgePdfPage[];
}

/**
 * Extracts a PDF's text; `ocrImage`, when present, recognizes the text of an image file with the same
 * helper (specs/knowledge-collections.md, "Images").
 */
export type KnowledgePdfExtractor = ((path: string, signal?: AbortSignal) => Promise<KnowledgePdfText>) & {
  ocrImage?: (path: string, signal?: AbortSignal) => Promise<KnowledgePdfText>;
};

/** A PDF that cannot be indexed; the message is shown as the skipped reason. */
export class KnowledgePdfError extends Error {}

const outputSchema = z.union([
  z.object({
    ok: z.literal(true),
    pageCount: z.number().int().nonnegative(),
    pages: z.array(
      z.object({ page: z.number().int().positive(), text: z.string(), method: z.enum(["text", "ocr", "empty"]) }),
    ),
  }),
  z.object({ ok: z.literal(false), code: z.string(), message: z.string() }),
]);

export async function resolvePdfTextHelper(env: NodeJS.ProcessEnv = process.env): Promise<string | undefined> {
  const candidate = env[PDF_TEXT_HELPER_PATH_ENV]?.trim();
  if (!candidate) return undefined;
  try {
    await access(candidate, constants.X_OK);
    return candidate;
  } catch {
    return undefined;
  }
}

/** Resolve the optional bundled extractor when a Host does not inject one. */
export async function resolveDefaultKnowledgePdfExtractor(): Promise<KnowledgePdfExtractor | undefined> {
  const helper = await resolvePdfTextHelper();
  return helper ? createHelperPdfExtractor(helper) : undefined;
}

export function createHelperPdfExtractor(helperPath: string): KnowledgePdfExtractor {
  const extractor: KnowledgePdfExtractor = (path, signal) =>
    runHelper(helperPath, [path, "--max-pages", String(KNOWLEDGE_PDF_MAX_PAGES), "--max-ocr-pages", String(KNOWLEDGE_PDF_MAX_OCR_PAGES)], signal);
  extractor.ocrImage = (path, signal) => runHelper(helperPath, ["--image", path], signal);
  return extractor;
}

function runHelper(helperPath: string, args: string[], signal: AbortSignal | undefined): Promise<KnowledgePdfText> {
  return new Promise((resolvePromise, reject) => {
      execFile(
        helperPath,
        args,
        { timeout: PDF_TIMEOUT_MS, maxBuffer: PDF_MAX_OUTPUT_BYTES, encoding: "utf8", ...(signal ? { signal } : {}) },
        (error, stdout) => {
          if (signal?.aborted) {
            reject(signal.reason instanceof Error ? signal.reason : new Error("PDF extraction was cancelled."));
            return;
          }
          let parsed: z.infer<typeof outputSchema> | undefined;
          try {
            const result = outputSchema.safeParse(JSON.parse(String(stdout).trim().split("\n").at(-1) ?? ""));
            parsed = result.success ? result.data : undefined;
          } catch {
            parsed = undefined;
          }
          if (parsed && !parsed.ok) {
            reject(new KnowledgePdfError(parsed.message));
            return;
          }
          if (!parsed) {
            const killed = (error as { killed?: boolean } | null)?.killed === true;
            reject(
              new KnowledgePdfError(
                killed ? "Text extraction took longer than 2 minutes." : "Text extraction failed.",
              ),
            );
            return;
          }
          resolvePromise({ pageCount: parsed.pageCount, pages: parsed.pages });
        },
      );
    });
}
