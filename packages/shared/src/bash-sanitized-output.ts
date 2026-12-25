// Sanitized Bash output provenance (row 3241). A new secret-bearing Bash run writes only masked
// bytes under a versioned directory and retains a receipt naming the exact writer generation. The
// receipt contains no secret values and is not a credential map. Older output locations keep their
// historical meaning and are not relabeled as sanitized.
import { z } from "zod";

export const BASH_SANITIZED_OUTPUT_DIR = "bash-sanitized-v1";
export const BASH_SANITIZED_RECEIPT_SUFFIX = ".receipt.json";

export const bashSanitizedOutputReceiptSchema = z.strictObject({
  version: z.literal(1),
  /** The absolute (or output-root-relative at creation) file this receipt describes. */
  outputFile: z.string().min(1),
  /** Random per-writer identity written before the child starts. */
  generation: z.string().regex(/^[a-f0-9]{32}$/u),
  sessionId: z.string().min(1),
  toolCallId: z.string().min(1),
  createdAt: z.string().min(1),
});

export type BashSanitizedOutputReceipt = z.infer<typeof bashSanitizedOutputReceiptSchema>;

export function bashSanitizedReceiptPath(outputFile: string): string {
  return `${outputFile}${BASH_SANITIZED_RECEIPT_SUFFIX}`;
}

/** Path identity only: callers must also verify the receipt and expected generation. */
export function isBashSanitizedOutputPath(outputFile: string): boolean {
  return outputFile.split(/[\\/]+/u).includes(BASH_SANITIZED_OUTPUT_DIR);
}

/**
 * Reads the retained receipt through the caller's own filesystem boundary. It succeeds only for
 * the versioned sanitized location, the exact output file and, when given, the expected generation
 * the in-process owner registered. No secret value is read or returned.
 */
export async function verifyBashSanitizedOutputReceipt(input: {
  outputFile: string;
  expectedGeneration?: string;
  readFile: (path: string) => Promise<string>;
}): Promise<boolean> {
  if (!isBashSanitizedOutputPath(input.outputFile)) return false;
  try {
    const receipt = bashSanitizedOutputReceiptSchema.safeParse(
      JSON.parse(await input.readFile(bashSanitizedReceiptPath(input.outputFile))) as unknown,
    );
    if (!receipt.success) return false;
    return (
      receipt.data.outputFile === input.outputFile &&
      (input.expectedGeneration === undefined ||
        receipt.data.generation === input.expectedGeneration)
    );
  } catch {
    return false;
  }
}
