// Row 1633: Main's owner of the tensor-parallel rank 0 process and its baselines
// (specs/orvlet-engine-distributed-tensor-parallel-row-1633.md, "Settings surface").
//
// - Nothing starts until the person presses Start serving (or Run baseline) with a group file,
//   pairing secret file and model folder they chose. Main checks the files, passes their paths to
//   the Engine (which reads the secret itself) and never stores or logs the secret.
// - Rank 0 gets a fresh 256-bit access key on its standard input, so only Main can call its Engine
//   API. Main reads rank 0's JSON status lines and keeps the last request's numbers.
// - A ring failure is shown with its code and reason. Main never restarts rank 0 or falls back to
//   another engine: the person starts serving again.
import { randomBytes } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { attachParentDeathWatchdog, withParentDeathWatchdogStdio, wrapWithParentDeathWatchdog } from "@orvlet/shared/parent-death-watchdog";
import {
  TENSOR_PARALLEL_CANCEL_CODES,
  tensorParallelConfigSchema,
  tensorParallelLayerShardedSchema,
  tensorParallelRunSchema,
  tensorParallelStateSchema,
  type TensorParallelConfig,
  type TensorParallelFailure,
  type TensorParallelLayerSharded,
  type TensorParallelPromptRequest,
  type TensorParallelPromptResult,
  type TensorParallelState,
} from "@orvlet/shared/tensor-parallel";

/** The fixed prompt of the layer-sharded baseline (the first prompt of row 1633's receipt set). */
export const TENSOR_PARALLEL_BASELINE_PROMPT = "Name the three primary colors in one short sentence.";
export const TENSOR_PARALLEL_BASELINE_TOKENS = 48;
const MAX_LINE_BYTES = 4 * 1024 * 1024;
const STOP_GRACE_MS = 15_000;
const BASELINE_TIMEOUT_MS = 10 * 60_000;

export interface TensorParallelServe {
  state(): TensorParallelState;
  start(config: TensorParallelConfig): Promise<TensorParallelState>;
  stop(): Promise<TensorParallelState>;
  prompt(request: TensorParallelPromptRequest): Promise<TensorParallelPromptResult>;
  runBaseline(config: TensorParallelConfig): Promise<TensorParallelState>;
  dispose(): Promise<void>;
}

interface Logger { info(message: string): void; warn(message: string): void }

type Spawn = (file: string, args: readonly string[], options: { detached: boolean; env: NodeJS.ProcessEnv; stdio: unknown[] }) => ChildProcess;

export function createTensorParallelServe(options: {
  executablePath: string | null;
  env: NodeJS.ProcessEnv;
  logger: Logger;
  /** Test seams. */
  spawn?: Spawn;
  fetch?: typeof fetch;
}): TensorParallelServe {
  const run = options.spawn ?? ((file, args, spawnOptions) => spawn(file, [...args], spawnOptions as Parameters<typeof spawn>[2]));
  const request = options.fetch ?? fetch;
  let current: TensorParallelState = options.executablePath
    ? { process: "stopped", baseline: { state: "idle" } }
    : { process: "unavailable", detail: "The Orvlet Engine is not included in this build.", baseline: { state: "idle" } };
  let child: ChildProcess | null = null;
  let baselineChild: ChildProcess | null = null;
  let token = "";
  let stopRequested = false;
  let exited: Promise<void> = Promise.resolve();

  const set = (next: Partial<TensorParallelState>) => {
    current = tensorParallelStateSchema.parse({ ...current, ...next });
  };

  function lines(stream: NodeJS.ReadableStream, onLine: (value: Record<string, unknown>) => void) {
    const reader = createInterface({ input: stream, crlfDelay: Infinity });
    reader.on("line", (line) => {
      if (line.length > MAX_LINE_BYTES || !line.startsWith("{")) return;
      try {
        const value = JSON.parse(line) as unknown;
        if (value && typeof value === "object" && !Array.isArray(value)) onLine(value as Record<string, unknown>);
      } catch { /* Not a status line. */ }
    });
  }

  function failureOf(value: Record<string, unknown>): TensorParallelFailure | undefined {
    if (value.ok !== false || typeof value.code !== "string") return undefined;
    return { code: value.code.slice(0, 64), message: typeof value.message === "string" ? value.message.slice(0, 2000) : "" };
  }

  async function checkFiles(config: TensorParallelConfig): Promise<void> {
    const group = await stat(config.groupFile).catch(() => null);
    if (!group?.isFile() || group.size > 64 * 1024) throw new Error("Choose the group file you wrote (a JSON file up to 64 KiB).");
    const secret = await stat(config.pskFile).catch(() => null);
    if (!secret?.isFile()) throw new Error("Choose the pairing secret file.");
    if ((secret.mode & 0o077) !== 0) throw new Error("The pairing secret file must be readable by you only (chmod 600).");
    const model = await stat(config.modelDir).catch(() => null);
    const modelConfig = await stat(join(config.modelDir, "config.json")).catch(() => null);
    if (!model?.isDirectory() || !modelConfig?.isFile()) throw new Error("Choose a model folder that holds config.json.");
    if (config.backend === "jaccl") {
      const devices = await stat(config.jacclDevicesFile!).catch(() => null);
      if (!devices?.isFile() || devices.size > 64 * 1024) throw new Error("Choose the JACCL devices file (a JSON rank matrix up to 64 KiB).");
    }
  }

  function launch(args: string[]) {
    if (!options.executablePath) throw new Error("The Orvlet Engine is not included in this build.");
    const wrapped = wrapWithParentDeathWatchdog(options.executablePath, args, { platform: process.platform });
    const started = run(wrapped.file, wrapped.args, {
      detached: true, env: options.env, stdio: withParentDeathWatchdogStdio(["pipe", "pipe", "pipe"]),
    });
    attachParentDeathWatchdog(started);
    // stderr carries MLX and Engine diagnostics; it is drained, not kept or logged.
    started.stderr?.resume();
    return started;
  }

  function signal(target: ChildProcess | null, name: NodeJS.Signals) {
    if (!target?.pid || target.exitCode !== null || target.signalCode !== null) return;
    try { target.kill(name); } catch { /* Already gone. */ }
  }

  function waitForExit(target: ChildProcess): Promise<void> {
    if (target.exitCode !== null || target.signalCode !== null) return Promise.resolve();
    return new Promise((resolve) => { target.once("exit", () => resolve()); target.once("error", () => resolve()); });
  }

  async function start(input: TensorParallelConfig): Promise<TensorParallelState> {
    if (current.process === "unavailable") throw new Error(current.detail ?? "The Orvlet Engine is not included in this build.");
    if (child) throw new Error("Tensor-parallel serving is already running. Stop it first.");
    if (baselineChild) throw new Error("A baseline is running. Wait for it to finish.");
    const config = tensorParallelConfigSchema.parse(input);
    await checkFiles(config);
    token = randomBytes(32).toString("hex");
    stopRequested = false;
    const args = ["mlx-tp-serve", "--group", config.groupFile, "--rank", "0", "--psk-file", config.pskFile,
      "--model-dir", config.modelDir, "--backend", config.backend,
      ...(config.backend === "jaccl"
        ? ["--jaccl-devices", config.jacclDevicesFile!, "--jaccl-coordinator", config.jacclCoordinator!]
        : []),
      "--port", "0",
      ...(config.profileCommunication ? ["--profile-communication"] : []), ...(config.reference ? ["--reference"] : [])];
    const started = launch(args);
    child = started;
    set({ process: "joining", detail: "Waiting for the other ranks to join the ring.", config, origin: undefined, model: undefined,
      failure: undefined, lastRun: undefined, singleProcess: undefined });
    started.stdin?.end(`${token}\n`);
    let failure: TensorParallelFailure | undefined;
    if (started.stdout) lines(started.stdout, (value) => {
      if (child !== started) return;
      const failed = failureOf(value);
      if (failed) { failure = failed; set({ failure: failed }); return; }
      switch (value.event) {
        case "joined": set({ detail: "The ring is formed; loading this Mac's shard." }); break;
        case "loaded": set({ detail: "The shard is loaded; starting the Engine API." }); break;
        case "serving": {
          const port = typeof value.port === "number" && Number.isInteger(value.port) ? value.port : 0;
          if (port < 1 || port > 65_535) break;
          set({ process: "serving", detail: undefined, origin: `http://127.0.0.1:${port}`,
            model: typeof value.model === "string" ? value.model.slice(0, 512) : undefined });
          options.logger.info(`[tensor-parallel] rank 0 serves the Engine API on 127.0.0.1:${port}`);
          break;
        }
        case "request": {
          const parsed = tensorParallelRunSchema.safeParse(value);
          if (!parsed.success) { options.logger.warn("[tensor-parallel] a request receipt did not validate"); break; }
          const reference = parsed.data.reference;
          set({ lastRun: parsed.data, ...(reference ? { singleProcess: {
            decodeTokensPerSecond: reference.singleProcessDecodeTokensPerSecond, prefillSeconds: reference.singleProcessPrefillSeconds,
            tokensCompared: reference.tokensCompared, tokensMatched: reference.tokensMatched,
            maximumLogitDifference: reference.maximumLogitDifference } } : {}) });
          break;
        }
        default: break;
      }
    });
    exited = new Promise<void>((resolve) => {
      const finish = (code: number | null, signalName: NodeJS.Signals | null) => {
        if (child !== started) { resolve(); return; }
        child = null;
        token = "";
        const clean = stopRequested && !failure;
        if (clean) {
          set({ process: "stopped", detail: undefined, origin: undefined });
        } else {
          set({ process: "failed", origin: undefined, detail: undefined,
            failure: failure ?? { code: "exited", message: `Rank 0 exited (${signalName ?? `exit code ${code ?? "unknown"}`}).` } });
        }
        options.logger.info(`[tensor-parallel] rank 0 ended (${failure?.code ?? signalName ?? code})`);
        resolve();
      };
      started.once("exit", finish);
      started.once("error", () => finish(null, null));
    });
    return current;
  }

  async function stop(): Promise<TensorParallelState> {
    const target = child;
    if (!target) return current;
    stopRequested = true;
    signal(target, "SIGTERM");
    const timer = setTimeout(() => signal(target, "SIGKILL"), STOP_GRACE_MS);
    await exited;
    clearTimeout(timer);
    return current;
  }

  async function prompt(input: TensorParallelPromptRequest): Promise<TensorParallelPromptResult> {
    if (current.process !== "serving" || !current.origin || !current.model || !token) {
      throw new Error("Tensor-parallel serving is not running.");
    }
    const ended = exited;
    let response: Response;
    try {
      response = await request(`${current.origin}/v1/chat/completions`, {
        method: "POST", redirect: "error",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model: current.model, messages: [{ role: "user", content: input.prompt }],
          max_tokens: input.maxTokens, stream: false }),
        signal: AbortSignal.timeout(30 * 60_000),
      });
    } catch {
      // The connection ended without a reply: rank 0 exited. Its failure line names why.
      let grace: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([ended, new Promise((resolve) => (grace = setTimeout(resolve, 3_000)))]);
      clearTimeout(grace);
      const failure = current.failure ?? { code: "connection_lost", message: "Rank 0 closed the connection without a reply." };
      return { ok: false, cancelled: true, failure };
    }
    const body = await response.json().catch(() => undefined) as Record<string, unknown> | undefined;
    if (response.ok && body) {
      const choices = Array.isArray(body.choices) ? body.choices as Array<Record<string, unknown>> : [];
      const message = choices[0]?.message as Record<string, unknown> | undefined;
      const usage = body.usage as Record<string, unknown> | undefined;
      return { ok: true, text: typeof message?.content === "string" ? message.content : "",
        outputTokens: typeof usage?.completion_tokens === "number" ? usage.completion_tokens : 0,
        finishReason: typeof choices[0]?.finish_reason === "string" ? String(choices[0]?.finish_reason).slice(0, 32) : "stop" };
    }
    const error = (body?.error ?? {}) as Record<string, unknown>;
    const code = typeof error.code === "string" ? error.code.slice(0, 64) : `http_${response.status}`;
    const failure = { code, message: typeof error.message === "string" ? error.message.slice(0, 2000) : "" };
    return { ok: false, cancelled: (TENSOR_PARALLEL_CANCEL_CODES as readonly string[]).includes(code) || code === "request_cancelled", failure };
  }

  async function runBaseline(input: TensorParallelConfig): Promise<TensorParallelState> {
    if (current.process === "unavailable") throw new Error(current.detail ?? "The Orvlet Engine is not included in this build.");
    if (child) throw new Error("Stop tensor-parallel serving before running the layer-sharded baseline.");
    if (baselineChild) throw new Error("A baseline is already running.");
    const config = tensorParallelConfigSchema.parse(input);
    if (config.backend !== "ring") throw new Error("The layer-sharded baseline runs over the ring; set Backend to ring.");
    await checkFiles(config);
    const started = launch(["mlx-ring-generate", "--group", config.groupFile, "--rank", "0", "--psk-file", config.pskFile,
      "--model-dir", config.modelDir, "--backend", "ring", "--placement", "planner", "--chat", "--max-tokens", String(TENSOR_PARALLEL_BASELINE_TOKENS),
      "--prompt", TENSOR_PARALLEL_BASELINE_PROMPT]);
    baselineChild = started;
    started.stdin?.end();
    set({ baseline: { state: "running" } });
    let failure: TensorParallelFailure | undefined;
    let result: TensorParallelLayerSharded | undefined;
    if (started.stdout) lines(started.stdout, (value) => {
      const failed = failureOf(value);
      if (failed) { failure = failed; return; }
      if (value.ok === true && typeof value.decodeTokensPerSecond === "number") {
        const steps = Array.isArray(value.stepMilliseconds) ? value.stepMilliseconds as number[][] : [];
        const decode = steps.length > 1 ? steps.slice(1) : steps;
        const width = decode[0]?.length ?? 0;
        const means = Array.from({ length: Math.min(width, 8) }, (_, column) =>
          decode.reduce((sum, row) => sum + (Number.isFinite(row[column]) ? row[column]! : 0), 0) / Math.max(decode.length, 1));
        const parsed = tensorParallelLayerShardedSchema.safeParse({
          placementSource: value.placementSource ?? "even", plannerMemoryBytes: value.plannerMemoryBytes ?? undefined,
          promptTokens: value.promptTokens, outputTokens: Array.isArray(value.generatedTokens) ? value.generatedTokens.length : 0,
          timeToFirstTokenSeconds: value.timeToFirstTokenSeconds, decodeTokensPerSecond: value.decodeTokensPerSecond,
          meanDecodeStepMilliseconds: means, ranks: value.ranks, measuredAt: new Date().toISOString(),
        });
        if (parsed.success) result = parsed.data;
        else failure = { code: "invalid_receipt", message: "The layer-sharded receipt did not validate." };
      }
    });
    const timer = setTimeout(() => signal(started, "SIGTERM"), BASELINE_TIMEOUT_MS);
    await waitForExit(started);
    clearTimeout(timer);
    baselineChild = null;
    if (result && !failure) set({ layerSharded: result, baseline: { state: "idle" } });
    else set({ baseline: { state: "failed", failure: failure ?? { code: "exited", message: "The baseline ended without a receipt." } } });
    return current;
  }

  return {
    state: () => current,
    start,
    stop,
    prompt,
    runBaseline,
    async dispose() {
      signal(baselineChild, "SIGTERM");
      await stop();
    },
  };
}
