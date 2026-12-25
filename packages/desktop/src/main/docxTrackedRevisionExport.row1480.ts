// Tracked-revision DOCX export (specs/docx-tracked-revisions-row1480.md): Main-side file writer
// over the pure shared builder. Validated input in, bytes atomically written, both readings back.
import { randomUUID } from "node:crypto";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import {
  acceptAllText,
  buildTrackedRevisionDocx,
  rejectAllText,
  trackedRevisionInputSchema,
  type TrackedRevisionInput,
} from "@orvlet/shared/docx-tracked-revisions";

export interface TrackedRevisionExportResult {
  outputPath: string;
  bytes: number;
  /** The intended final text (insertions kept, deletions dropped), one string per paragraph. */
  acceptAllText: string[];
  /** The source text (deletions kept, insertions dropped), one string per paragraph. */
  rejectAllText: string[];
}

/** Writes a tracked-revision `.docx` for `rawInput`; invalid input is refused before any write. */
export async function writeTrackedRevisionDocxFile(
  rawInput: TrackedRevisionInput,
  outputPath: string,
): Promise<TrackedRevisionExportResult> {
  const input = trackedRevisionInputSchema.parse(rawInput);
  const bytes = buildTrackedRevisionDocx(input);
  await mkdir(dirname(outputPath), { recursive: true });
  const temporary = `${outputPath}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, bytes, { mode: 0o600, flag: "wx" });
    await rename(temporary, outputPath);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
  return {
    outputPath,
    bytes: bytes.length,
    acceptAllText: acceptAllText(input.paragraphs),
    rejectAllText: rejectAllText(input.paragraphs),
  };
}
