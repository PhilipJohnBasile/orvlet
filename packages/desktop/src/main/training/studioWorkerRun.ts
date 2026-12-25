/** Runs one Python worker command that reports a single result event (Model Studio rows 2807 and later). */
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { trainingChildEnvironment, type StartTrainingProcess } from "./trainingProcess.js";

export async function runWorkerEvent<T>(input: {
  python: string;
  workerScript: string;
  env: NodeJS.ProcessEnv;
  startProcess: StartTrainingProcess;
  workDirectory: string;
  command: string;
  config: unknown;
  event: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}): Promise<T> {
  await mkdir(input.workDirectory, { recursive: true, mode: 0o700 });
  const configFile = join(input.workDirectory, `${input.command}.json`);
  await writeFile(configFile, JSON.stringify(input.config), { mode: 0o600 });
  let result: T | undefined;
  const failures: string[] = [];
  const child = input.startProcess({
    command: input.python,
    args: ["-E", "-s", "-B", input.workerScript, input.command, configFile],
    cwd: input.workDirectory,
    env: trainingChildEnvironment(input.env),
    logFile: join(input.workDirectory, `${input.command}-worker.log`),
    onLine: (line) => {
      try {
        const event = JSON.parse(line) as { event?: string; message?: string; result?: T };
        if (event.event === input.event) result = event.result;
        if (event.event === "error" && event.message) failures.push(event.message);
      } catch {
        // Not a protocol line.
      }
    },
  });
  const stop = () => void child.stop({ graceMs: 1_000, killMs: 1_000 });
  input.signal?.addEventListener("abort", stop, { once: true });
  const timer = setTimeout(stop, input.timeoutMs ?? 20 * 60_000);
  timer.unref?.();
  try {
    const exit = await child.exited;
    if (exit.spawnError) throw new Error(`The ${input.command} worker could not start: ${exit.spawnError}`);
    if (input.signal?.aborted) throw new Error(`The ${input.command} run was cancelled.`);
    if (exit.code !== 0 || failures.length) throw new Error(failures[0] ?? `The ${input.command} worker exited with ${exit.code ?? exit.signal}.`);
  } finally {
    clearTimeout(timer);
    input.signal?.removeEventListener("abort", stop);
  }
  if (result === undefined) throw new Error(`The ${input.command} worker returned no result.`);
  return result;
}
