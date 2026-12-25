import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";
import { trainingEvaluationReportSchema, type AdapterRecord, type TrainingEvaluationReport } from "@orvlet/shared/train-and-export";
import { hashRegularFile, hashTrainingModelDirectory, readRegularFile } from "./trainingEvaluation.js";

const REPORT_FILE = /^\.orvlet-training-evaluation-[0-9a-f-]{36}\.json$/u;

/** Main inspects persisted report sidecars before publishing them in the adapter library. */
export async function inspectTrainingEvaluationReports(
  directory: string,
  adapter: AdapterRecord,
  resolveModel?: (id: string) => Promise<string | undefined>,
): Promise<TrainingEvaluationReport[]> {
  const reports: TrainingEvaluationReport[] = [];
  const entries = (await readdir(directory, { withFileTypes: true })).filter((entry) => entry.isFile() && REPORT_FILE.test(entry.name)).slice(0, 100);
  if (!entries.length) return reports;
  const adapterHash = await hashRegularFile(join(directory, "adapters.safetensors")).catch(() => undefined);
  if (adapterHash !== adapter.adapterSHA256) return reports;
  for (const entry of entries) {
    try {
      const path = join(directory, entry.name);
      const info = await lstat(path);
      if (!info.isFile() || info.size > 1024 * 1024) continue;
      const content = await readRegularFile(path);
      if (content.length > 1024 * 1024) continue;
      const result = trainingEvaluationReportSchema.safeParse(JSON.parse(content.toString("utf8")));
      if (!result.success) continue;
      const report = result.data;
      if (entry.name !== `.orvlet-training-evaluation-${report.id}.json` || report.artifacts.adapter.id !== adapter.id ||
          report.artifacts.baseModel.id !== adapter.baseModel || report.artifacts.adapter.sha256 !== adapterHash ||
          report.trainingDatasetSHA256 !== adapter.datasetSHA256) continue;
      let verified = report.evidenceVerified;
      for (const artifact of [report.artifacts.baseModel, report.artifacts.fusedModel]) {
        const modelPath = await resolveModel?.(artifact.id).catch(() => undefined);
        const hash = modelPath ? await hashTrainingModelDirectory(modelPath).catch(() => undefined) : undefined;
        if (!artifact.sha256 || hash !== artifact.sha256) verified = false;
      }
      const currentAdapterHash = await hashRegularFile(join(directory, "adapters.safetensors")).catch(() => undefined);
      if (currentAdapterHash !== adapterHash) continue;
      reports.push({ ...report, evidenceVerified: verified });
    } catch {
      // Invalid sidecars do not prevent ordinary adapters from loading.
    }
  }
  return reports.sort((a, b) => b.createdAt - a.createdAt);
}
