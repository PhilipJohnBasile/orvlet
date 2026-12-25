/**
 * Main's adapter set evaluation (specs/model-lab-lifecycle-rows-1614-1616.md, "Local fine-tune
 * wiring", row 1614): hashes the exact evaluation-set bytes the user chose, runs the worker's
 * `evaluate-set` command on base model + adapter, and returns a `main-measured` monitoring record.
 * The worker re-checks the hash, so a file changed after Main read it is refused rather than scored.
 */
import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  ADAPTER_SET_EVALUATION_MAX_BYTES,
  ADAPTER_SET_EVALUATION_MAX_EXAMPLES,
  adapterSetEvaluationWorkerResultSchema,
  evaluationRecordFromSetEvaluation,
  type ModelEvaluationRecord,
} from "@orvlet/shared/train-and-export";
import { trainingChildEnvironment, type StartTrainingProcess } from "./trainingProcess.js";

/** Scoring a small model on a few hundred rows takes seconds; a stuck worker is stopped. */
export const ADAPTER_SET_EVALUATION_TIMEOUT_MS = 15 * 60_000;

/** Read at most the bounded size; a larger file is refused, never truncated. */
export async function readEvaluationSet(path: string): Promise<{ bytes: Buffer; sha256: string; rows: number }> {
  const handle = await open(path, "r");
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new Error("The evaluation set is not a regular file.");
    if (info.size > ADAPTER_SET_EVALUATION_MAX_BYTES) {
      throw new Error(`The evaluation set is larger than ${ADAPTER_SET_EVALUATION_MAX_BYTES / (1024 * 1024)} MiB.`);
    }
    const bytes = Buffer.alloc(info.size);
    const { bytesRead } = await handle.read(bytes, 0, info.size, 0);
    if (bytesRead !== info.size) throw new Error("The evaluation set changed while it was being read.");
    let rows = 0;
    for (const line of bytes.toString("utf8").split("\n")) {
      if (!line.trim()) continue;
      rows += 1;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        throw new Error(`Evaluation set row ${rows} is not valid JSON.`);
      }
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error(`Evaluation set row ${rows} is not a JSON object.`);
    }
    if (rows === 0) throw new Error("The evaluation set is empty.");
    if (rows > ADAPTER_SET_EVALUATION_MAX_EXAMPLES) {
      throw new Error(`The evaluation set has ${rows} rows; at most ${ADAPTER_SET_EVALUATION_MAX_EXAMPLES} are scored.`);
    }
    return { bytes, sha256: createHash("sha256").update(bytes).digest("hex"), rows };
  } finally {
    await handle.close();
  }
}

export async function evaluateAdapterOnSet(input: {
  python: string;
  workerScript: string;
  env: NodeJS.ProcessEnv;
  startProcess: StartTrainingProcess;
  /** A private scratch directory under Training; removed afterwards. */
  workDirectory: string;
  modelPath: string;
  adapterDirectory: string;
  adapterId: string;
  lineId: string;
  evaluationSetPath: string;
  evaluationSetVersion: string;
  maxSequenceLength: number;
  maskPrompt: boolean;
  now: () => number;
  signal?: AbortSignal;
  timeoutMs?: number;
}): Promise<ModelEvaluationRecord> {
  const set = await readEvaluationSet(input.evaluationSetPath);
  await mkdir(input.workDirectory, { recursive: true, mode: 0o700 });
  try {
    const config = join(input.workDirectory, "evaluate-set.json");
    await writeFile(
      config,
      JSON.stringify({
        modelPath: input.modelPath,
        adapterDirectory: input.adapterDirectory,
        evaluationSetPath: input.evaluationSetPath,
        expectedSHA256: set.sha256,
        maxExamples: set.rows,
        maxSequenceLength: input.maxSequenceLength,
        maskPrompt: input.maskPrompt,
        workDirectory: input.workDirectory,
      }),
      { mode: 0o600 },
    );
    let result: unknown;
    const failures: string[] = [];
    const child = input.startProcess({
      command: input.python,
      args: ["-E", "-s", "-B", input.workerScript, "evaluate-set", config],
      cwd: input.workDirectory,
      env: trainingChildEnvironment(input.env),
      logFile: join(input.workDirectory, "worker.log"),
      onLine: (line) => {
        try {
          const event = JSON.parse(line) as { event?: string; message?: string; result?: unknown };
          if (event.event === "set-evaluation") result = event.result;
          if (event.event === "error" && event.message) failures.push(event.message);
        } catch {
          // Not a protocol line.
        }
      },
    });
    const stop = () => void child.stop({ graceMs: 1_000, killMs: 1_000 });
    if (input.signal?.aborted) stop();
    input.signal?.addEventListener("abort", stop, { once: true });
    const timer = setTimeout(stop, input.timeoutMs ?? ADAPTER_SET_EVALUATION_TIMEOUT_MS);
    timer.unref?.();
    try {
      const exit = await child.exited;
      if (exit.spawnError) throw new Error(`The evaluation worker could not start: ${exit.spawnError}`);
      if (input.signal?.aborted) throw new Error("The evaluation was cancelled.");
      if (exit.code !== 0) throw new Error(failures[0] ?? `The evaluation worker exited with ${exit.code ?? exit.signal}.`);
    } finally {
      clearTimeout(timer);
      input.signal?.removeEventListener("abort", stop);
    }
    const parsed = adapterSetEvaluationWorkerResultSchema.safeParse(result);
    if (!parsed.success) throw new Error("The evaluation worker returned no readable measurement.");
    return evaluationRecordFromSetEvaluation({
      id: randomUUID(),
      artifactId: input.adapterId,
      lineId: input.lineId,
      expectedSHA256: set.sha256,
      evaluationSetVersion: input.evaluationSetVersion,
      result: parsed.data,
      at: input.now(),
    });
  } finally {
    await rm(input.workDirectory, { recursive: true, force: true });
  }
}
