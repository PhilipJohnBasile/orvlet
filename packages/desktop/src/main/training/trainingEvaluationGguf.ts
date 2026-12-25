import { basename, dirname } from "node:path";
import { z } from "zod";
import { trainingEvaluationReportSchema, type TrainingEvaluationReport } from "@orvlet/shared/train-and-export";
import { hashRegularFile, hashTrainingModelDirectory } from "./trainingEvidenceFiles.js";

/** GGUF export reports (specs/training-evaluation-v153-row1423.md, "GGUF conversion check"). */
const missing = (reason: string) => ({ status: "missing" as const, reason: reason.slice(0, 512) });

/** The worker's reload statistics for a 16-bit GGUF, validated before Main records them. */
export const ggufWorkerStatisticsSchema = z
  .strictObject({
    tensors: z.discriminatedUnion("status", [
      z.strictObject({
        status: z.literal("measured"),
        compared: z.number().int().min(1).max(1_000_000),
        identical: z.number().int().min(0).max(1_000_000),
        maxAbsDifference: z.number().finite().min(0),
      }),
      z.strictObject({ status: z.literal("missing"), reason: z.string().min(1).max(512) }),
    ]),
    tokenizer: z.discriminatedUnion("status", [
      z.strictObject({
        status: z.literal("measured"),
        ggufTokens: z.number().int().min(0).max(10_000_000),
        vocabularyTokens: z.number().int().min(0).max(10_000_000),
        matching: z.number().int().min(0).max(10_000_000),
      }),
      z.strictObject({ status: z.literal("missing"), reason: z.string().min(1).max(512) }),
    ]),
  });

/**
 * Binds a GGUF export report to the file and folder that reached the models folder. Only an F16
 * export whose final bytes equal the reloaded 16-bit GGUF keeps its reloaded measurement; a
 * quantized file was made from that GGUF by the engine and is never presented as reloaded itself.
 */
export async function bindTrainingEvaluationToFinalGguf(
  report: TrainingEvaluationReport,
  finalFile: string,
): Promise<TrainingEvaluationReport> {
  const gguf = report.gguf;
  if (!gguf) throw new Error("The report is not a GGUF export report.");
  const folder = dirname(finalFile);
  const [fileDigest, folderDigest] = await Promise.all([
    hashRegularFile(finalFile).catch(() => undefined),
    hashTrainingModelDirectory(folder).catch(() => undefined),
  ]);
  const fusedModel = folderDigest
    ? { id: basename(folder), sha256: folderDigest, reason: null }
    : { id: basename(folder), sha256: null, reason: "The final model could not be hashed safely." };
  if (gguf.quantization === "F16" && fileDigest && fileDigest === gguf.source.sha256 && folderDigest) {
    return trainingEvaluationReportSchema.parse({ ...report, artifacts: { ...report.artifacts, fusedModel } });
  }
  const changed = gguf.quantization === "F16" || !folderDigest;
  const reason = changed
    ? "The final model bytes differ from the artifact that was reloaded and measured."
    : `The ${gguf.quantization} file was quantized from the reloaded 16-bit GGUF and was not reloaded itself.`;
  return trainingEvaluationReportSchema.parse({
    ...report,
    evidenceVerified: changed ? false : report.evidenceVerified,
    artifacts: { ...report.artifacts, fusedModel },
    evaluation: changed ? { ...report.evaluation, reason } : report.evaluation,
    measurements: { ...report.measurements, reloadedFusedModel: missing(reason) },
    outputEquivalence: missing(reason),
  });
}

