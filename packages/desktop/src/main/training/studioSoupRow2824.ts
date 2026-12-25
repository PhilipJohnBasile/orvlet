/** Runs the worker's `soup` command (row 2824): an exact weighted sum of LoRA adapters written to a folder. */
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { trainingChildEnvironment, type StartTrainingProcess } from "./trainingProcess.js";

export async function runSoup(input: {
  python: string;
  workerScript: string;
  env: NodeJS.ProcessEnv;
  startProcess: StartTrainingProcess;
  workDirectory: string;
  adapters: readonly string[];
  weights: readonly number[];
  out: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}): Promise<{ rank: number }> {
  await mkdir(input.workDirectory, { recursive: true, mode: 0o700 });
  const config = join(input.workDirectory, "soup.json");
  await writeFile(config, JSON.stringify({ adapters: input.adapters, weights: input.weights, out: input.out }), { mode: 0o600 });
  let result: { rank?: number } | undefined;
  const failures: string[] = [];
  const child = input.startProcess({
    command: input.python,
    args: ["-E", "-s", "-B", input.workerScript, "soup", config],
    cwd: input.workDirectory,
    env: trainingChildEnvironment(input.env),
    logFile: join(input.workDirectory, "soup-worker.log"),
    onLine: (line) => {
      try {
        const event = JSON.parse(line) as { event?: string; message?: string; result?: { rank?: number } };
        if (event.event === "soup") result = event.result;
        if (event.event === "error" && event.message) failures.push(event.message);
      } catch {
        // Not a protocol line.
      }
    },
  });
  const stop = () => void child.stop({ graceMs: 1_000, killMs: 1_000 });
  input.signal?.addEventListener("abort", stop, { once: true });
  const timer = setTimeout(stop, input.timeoutMs ?? 5 * 60_000);
  timer.unref?.();
  try {
    const exit = await child.exited;
    if (exit.spawnError) throw new Error(`The soup worker could not start: ${exit.spawnError}`);
    if (exit.code !== 0 || failures.length) throw new Error(failures[0] ?? `The soup worker exited with ${exit.code ?? exit.signal}.`);
  } finally {
    clearTimeout(timer);
    input.signal?.removeEventListener("abort", stop);
  }
  if (!result?.rank) throw new Error("The soup worker returned no result.");
  return { rank: result.rank };
}
