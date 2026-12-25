/** Scores a model (optionally with an adapter) on a versioned set and returns every example's loss (row 2825). */
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { readEvaluationSet } from "./adapterSetEvaluationRow1614.js";
import { trainingChildEnvironment, type StartTrainingProcess } from "./trainingProcess.js";

const resultSchema = z.object({ evaluationSetSHA256: z.string().regex(/^[0-9a-f]{64}$/u), examples: z.number().int(), tokens: z.number(), meanTokenLoss: z.number(), perExampleLoss: z.array(z.number()), perExampleRow: z.array(z.number().int()) });
export type SetScore = z.infer<typeof resultSchema>;

export async function scoreEvaluationSet(input: {
  python: string; workerScript: string; env: NodeJS.ProcessEnv; startProcess: StartTrainingProcess; workDirectory: string;
  modelPath: string; adapterDirectory?: string; evaluationSetPath: string; maxSequenceLength: number; maskPrompt: boolean; signal?: AbortSignal; timeoutMs?: number;
}): Promise<SetScore & { rows: number }> {
  const set = await readEvaluationSet(input.evaluationSetPath);
  await mkdir(input.workDirectory, { recursive: true, mode: 0o700 });
  try {
    const config = join(input.workDirectory, "evaluate-set.json");
    await writeFile(config, JSON.stringify({ modelPath: input.modelPath, ...(input.adapterDirectory ? { adapterDirectory: input.adapterDirectory } : {}), evaluationSetPath: input.evaluationSetPath, expectedSHA256: set.sha256, maxExamples: set.rows, maxSequenceLength: input.maxSequenceLength, maskPrompt: input.maskPrompt, workDirectory: input.workDirectory }), { mode: 0o600 });
    let result: unknown;
    const failures: string[] = [];
    const child = input.startProcess({
      command: input.python, args: ["-E", "-s", "-B", input.workerScript, "evaluate-set", config], cwd: input.workDirectory, env: trainingChildEnvironment(input.env), logFile: join(input.workDirectory, "worker.log"),
      onLine: (line) => {
        try {
          const event = JSON.parse(line) as { event?: string; message?: string; result?: unknown };
          if (event.event === "set-evaluation") result = event.result;
          if (event.event === "error" && event.message) failures.push(event.message);
        } catch { /* not a protocol line */ }
      },
    });
    const stop = () => void child.stop({ graceMs: 1_000, killMs: 1_000 });
    input.signal?.addEventListener("abort", stop, { once: true });
    const timer = setTimeout(stop, input.timeoutMs ?? 15 * 60_000);
    timer.unref?.();
    try {
      const exit = await child.exited;
      if (exit.spawnError) throw new Error(`The evaluation worker could not start: ${exit.spawnError}`);
      if (exit.code !== 0) throw new Error(failures[0] ?? `The evaluation worker exited with ${exit.code ?? exit.signal}.`);
    } finally {
      clearTimeout(timer);
      input.signal?.removeEventListener("abort", stop);
    }
    const parsed = resultSchema.safeParse(result);
    if (!parsed.success) throw new Error("The evaluation worker returned no readable measurement.");
    // Rows are scored in tokenized-length order; put every loss back at its row of the set.
    if (parsed.data.perExampleRow.length !== parsed.data.perExampleLoss.length || parsed.data.perExampleLoss.length !== set.rows) throw new Error("The scorer skipped some evaluation rows, so per-row comparison is not possible.");
    const inOrder = Array.from({ length: set.rows }, () => 0);
    parsed.data.perExampleRow.forEach((row, position) => { inOrder[row] = parsed.data.perExampleLoss[position]!; });
    return { ...parsed.data, perExampleLoss: inOrder, rows: set.rows };
  } finally {
    await rm(input.workDirectory, { recursive: true, force: true });
  }
}
