// Office document text on the Local Host (specs/knowledge-collections.md, "What is indexed"):
// extracted in the extraction worker thread within a time budget, never on the Host's event loop.
import type { OfficeDocumentKind } from "@orvlet/shared/office-text";
import { ExtractionTimeoutError, sharedExtractionWorker } from "./extractionWorkerClient.js";

/** Time budget for one Office document. */
export const OFFICE_EXTRACTION_BUDGET_MS = 30_000;

export async function extractOfficeTextOffThread(
  bytes: Uint8Array,
  kind: OfficeDocumentKind,
  signal?: AbortSignal,
): Promise<string> {
  try {
    return await sharedExtractionWorker().run<string>({ kind: "office", bytes, officeKind: kind }, OFFICE_EXTRACTION_BUDGET_MS, signal);
  } catch (error) {
    if (error instanceof ExtractionTimeoutError) throw new Error(`Text extraction ${error.message}.`);
    throw error;
  }
}
