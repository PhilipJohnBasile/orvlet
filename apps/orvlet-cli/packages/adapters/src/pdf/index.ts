import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  PdfDocumentPortError,
  READ_PDF_AVAILABILITY_TIMEOUT_MS,
  READ_PDF_INFO_TIMEOUT_MS,
  READ_PDF_MAX_PAGES_PER_REQUEST,
  READ_PDF_RENDER_TIMEOUT_MS,
  type ExecutionPort,
  type ExecutionResult,
  type PdfDocumentPageCountRequest,
  type PdfDocumentPort,
  type PdfDocumentRenderPagesRequest,
  type PdfDocumentRenderedPage,
} from "@orvlet/contracts";

export interface PopplerPdfDocumentAdapterOptions {
  executionPort: ExecutionPort;
  tempRoot?: string;
}

const BROKEN_PDF_STRUCTURE_PATTERN =
  /Syntax Error(?: \(\d+\))?: Couldn't (?:find trailer dictionary|read xref table)/iu;

export function createPopplerPdfDocumentAdapter(
  options: PopplerPdfDocumentAdapterOptions,
): PdfDocumentPort {
  return new PopplerPdfDocumentAdapter(options);
}

class PopplerPdfDocumentAdapter implements PdfDocumentPort {
  private availabilityConfirmed = false;

  constructor(private readonly options: PopplerPdfDocumentAdapterOptions) {}

  async getPageCount(
    request: PdfDocumentPageCountRequest,
    options?: { signal?: AbortSignal },
  ): Promise<number | undefined> {
    const result = await this.options.executionPort.run(
      {
        command: { mode: "argv", file: "pdfinfo", args: [request.filePath] },
        timeoutMs: READ_PDF_INFO_TIMEOUT_MS,
        trace: request.trace,
      },
      options?.signal ? { signal: options.signal } : undefined,
    );
    if (result.cancelled || options?.signal?.aborted) {
      throw new PdfDocumentPortError("cancelled", "PDF inspection was cancelled.");
    }
    if (result.status !== "completed" || result.exitCode !== 0) return undefined;
    const match = /^Pages:\s+(\d+)\s*$/imu.exec(result.stdout.text);
    const pageCount = Number(match?.[1]);
    return Number.isSafeInteger(pageCount) && pageCount >= 0 ? pageCount : undefined;
  }

  async renderPages(
    request: PdfDocumentRenderPagesRequest,
    options?: { signal?: AbortSignal },
  ): Promise<PdfDocumentRenderedPage[]> {
    await this.ensureAvailable(request, options?.signal);
    let directory: string;
    try {
      directory = await mkdtemp(join(this.options.tempRoot ?? tmpdir(), "orvlet-read-pdf-"));
    } catch (error) {
      throwPdfIoError(
        error,
        options?.signal,
        "Unable to create a temporary directory for PDF page extraction.",
      );
    }
    const outputPrefix = join(directory, "page");
    let operationFailed = false;
    try {
      const result = await this.options.executionPort.run(
        {
          command: {
            mode: "argv",
            file: "pdftoppm",
            args: [
              "-jpeg",
              "-r",
              "100",
              "-f",
              String(request.firstPage),
              "-l",
              String(request.lastPage),
              request.filePath,
              outputPrefix,
            ],
          },
          timeoutMs: READ_PDF_RENDER_TIMEOUT_MS,
          trace: request.trace,
        },
        options?.signal ? { signal: options.signal } : undefined,
      );
      assertRenderSucceeded(result, request);
      return await readRenderedPages(directory, options?.signal);
    } catch (error) {
      operationFailed = true;
      throw error;
    } finally {
      try {
        await rm(directory, { recursive: true, force: true });
      } catch (error) {
        // Reason: cleaning errors that cover up the primary error would lose the already-completed Poppler Stable classification; only as the main process
        // On success, a cleanup failure reveals an I/O error; the failure path continues to preserve the original cause.
        if (!operationFailed) {
          throwPdfIoError(error, options?.signal, "Unable to remove temporary PDF page images.");
        }
      }
    }
  }

  private async ensureAvailable(
    request: PdfDocumentPageCountRequest,
    signal?: AbortSignal,
  ): Promise<void> {
    if (this.availabilityConfirmed) return;
    const result = await this.options.executionPort.run(
      {
        command: { mode: "argv", file: "pdftoppm", args: ["-v"] },
        timeoutMs: READ_PDF_AVAILABILITY_TIMEOUT_MS,
        trace: request.trace,
      },
      signal ? { signal } : undefined,
    );
    if (result.cancelled || signal?.aborted) {
      throw new PdfDocumentPortError("cancelled", "PDF page extraction was cancelled.");
    }
    if (result.timedOut || result.status === "timed_out") {
      // An availability check timing out means the command was launched but did not respond in time; it is not equivalent to Poppler being absent.
      throw new PdfDocumentPortError(
        "timeout",
        `PDF page extraction availability check timed out after ${READ_PDF_AVAILABILITY_TIMEOUT_MS}ms.`,
      );
    }
    if (!isAvailableProbeResult(result)) {
      throw new PdfDocumentPortError(
        "unavailable",
        "Missing `pdftoppm`: install Poppler (`brew install poppler` on macOS or `apt-get install poppler-utils` on Debian/Ubuntu) to render PDF pages.",
        { cause: result.error?.cause },
      );
    }
    // Failure results cannot be cacheed; user installed Poppler The same process should be immediately restored.
    this.availabilityConfirmed = true;
  }
}

function assertRenderSucceeded(
  result: ExecutionResult,
  request: PdfDocumentRenderPagesRequest,
): void {
  if (result.cancelled) {
    throw new PdfDocumentPortError("cancelled", "PDF page extraction was cancelled.");
  }
  if (result.timedOut || result.status === "timed_out") {
    throw new PdfDocumentPortError(
      "timeout",
      `PDF page extraction timed out after ${READ_PDF_RENDER_TIMEOUT_MS}ms.`,
    );
  }
  if (result.status === "completed" && result.exitCode === 0) return;

  const stderr = result.stderr.text;
  const detail = [stderr, result.stdout.text, result.error?.message]
    .filter((value): value is string => typeof value === "string" && value.trim().length > 0)
    .join("\n")
    .trim();
  if (/password/iu.test(stderr)) {
    throw new PdfDocumentPortError(
      "password_protected",
      "PDF is password-protected. Please provide an unprotected version.",
    );
  }
  const pageRangeMatch = /Wrong page range given[\s\S]*last page \((\d+)\)/iu.exec(stderr);
  if (pageRangeMatch) {
    const documentPageCount = Number(pageRangeMatch[1]);
    if (documentPageCount === 0) {
      throw new PdfDocumentPortError(
        "corrupted",
        "PDF reports 0 pages (empty page tree). The PDF may be invalid.",
      );
    }
    if (Number.isSafeInteger(documentPageCount) && documentPageCount >= 1) {
      const requestedRange =
        request.firstPage === request.lastPage
          ? `page ${request.firstPage}`
          : `pages ${request.firstPage}-${request.lastPage}`;
      const exampleEnd = Math.min(documentPageCount, READ_PDF_MAX_PAGES_PER_REQUEST);
      throw new PdfDocumentPortError(
        "page_out_of_range",
        `Requested ${requestedRange} is outside the document (PDF has ${documentPageCount} page${documentPageCount === 1 ? "" : "s"}). Use a range within 1-${documentPageCount}, maximum ${READ_PDF_MAX_PAGES_PER_REQUEST} pages per request (e.g. pages: "1-${exampleEnd}").`,
      );
    }
  }
  const diagnosticLines = stderr.split("\n");
  const firstDiagnostic = diagnosticLines[0] ?? "";
  const hasCommandOrInternalError = diagnosticLines.some((line) =>
    /^(?:Command Line Error|Internal Error)(?: \(\d+\))?: /u.test(line),
  );
  const isInputIoError =
    firstDiagnostic.startsWith("I/O Error: ") && firstDiagnostic.includes(`'${request.filePath}'`);
  const isInputPermissionError = firstDiagnostic.startsWith("Permission Error: ");
  if ((isInputIoError || isInputPermissionError) && !hasCommandOrInternalError) {
    // falling in process_failed, Avoid guessing error categories with broad keywords.
    throw new PdfDocumentPortError(
      isInputPermissionError ? "permission_denied" : "io_error",
      `Could not render PDF: ${firstDiagnostic}`,
    );
  }
  // Cause: wide matching detail Identify the file name and non-related diagnosis as a password, permission or damaging error;
  // It is only known to analyze Poppler stderr, The remaining failure remains process_failed.
  if (/damaged|corrupt|invalid/iu.test(stderr) || BROKEN_PDF_STRUCTURE_PATTERN.test(stderr)) {
    throw new PdfDocumentPortError("corrupted", "PDF file is corrupted or invalid.");
  }
  throw new PdfDocumentPortError(
    "process_failed",
    detail.length > 0 ? `pdftoppm failed: ${detail}` : "pdftoppm failed.",
    { cause: result.error?.cause },
  );
}

async function readRenderedPages(
  directory: string,
  signal?: AbortSignal,
): Promise<PdfDocumentRenderedPage[]> {
  let names: string[];
  try {
    names = await readdir(directory);
  } catch (error) {
    throwPdfIoError(error, signal, "Unable to list rendered PDF page images.");
  }
  const files = names
    .map((name) => ({ name, pageNumber: renderedPageNumber(name) }))
    .filter(
      (entry): entry is { name: string; pageNumber: number } => entry.pageNumber !== undefined,
    )
    .sort((left, right) => left.pageNumber - right.pageNumber);
  if (files.length === 0) {
    throw new PdfDocumentPortError(
      "corrupted",
      "pdftoppm produced no output pages. The PDF may be invalid.",
    );
  }
  try {
    return await Promise.all(
      files.map(async ({ name, pageNumber }) => ({
        data: new Uint8Array(
          await readFile(join(directory, name), signal === undefined ? undefined : { signal }),
        ),
        mediaType: "image/jpeg" as const,
        pageNumber,
      })),
    );
  } catch (error) {
    if (signal?.aborted) {
      throw new PdfDocumentPortError("cancelled", "PDF page extraction was cancelled.", {
        cause: error,
      });
    }
    throw new PdfDocumentPortError("io_error", "Unable to read rendered PDF page images.", {
      cause: error,
    });
  }
}

function isAvailableProbeResult(result: ExecutionResult): boolean {
  if (result.status !== "completed" && result.status !== "failed") return false;
  return (
    result.exitCode === 0 ||
    (result.exitCode !== undefined && result.exitCode !== 127 && result.stderr.text.length > 0)
  );
}

function throwPdfIoError(error: unknown, signal: AbortSignal | undefined, message: string): never {
  if (signal?.aborted) {
    throw new PdfDocumentPortError("cancelled", "PDF page extraction was cancelled.", {
      cause: error,
    });
  }
  throw new PdfDocumentPortError("io_error", message, { cause: error });
}

function renderedPageNumber(name: string): number | undefined {
  const match = /-(\d+)\.jpg$/iu.exec(name);
  const pageNumber = Number(match?.[1]);
  return Number.isSafeInteger(pageNumber) && pageNumber >= 1 ? pageNumber : undefined;
}
