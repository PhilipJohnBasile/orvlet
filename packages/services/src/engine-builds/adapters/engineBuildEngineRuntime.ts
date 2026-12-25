// Engine builds (specs/agent-built-inference-engines.md, "Evidence gates" and "Serving"): runs one
// candidate in its own Orvlet Engine process group over the engine's stdio control channel and its
// OpenAI-compatible loopback API. Load time, warmups and every repetition are charged to the
// candidate; the process tree is ended and checked before the attempt settles.
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { kernelSourceSchema, MAX_KERNELS, type EngineBuildKernelDigest, type EngineBuildKernelSource, type EngineBuildMeasurement, type EngineBuildSample, type EngineBuildWorkload, type EngineProfile } from "../domain/engineBuildModel.js";
import type { EngineBuildMeasureRequest, EngineBuildRuntimePort, EngineBuildServeHandle } from "../app/ports.js";

interface ControlMessage { type?: string; port?: number; id?: string; ok?: boolean; result?: unknown; error?: { message?: string } }

function groupAlive(pid: number): boolean {
  try { process.kill(-pid, 0); return true; } catch { return false; }
}

class EngineProcess {
  readonly token = randomBytes(32).toString("hex");
  port = 0;
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly pending = new Map<string, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  private tail = "";
  private stderr = "";
  private readonly ready: Promise<void>;
  private exited = false;

  private constructor(binary: string, private readonly stateDirectory: string, modelFolder: string) {
    // Its own process group, so the whole tree can be ended and verified.
    this.child = spawn(binary, [], { stdio: ["pipe", "pipe", "pipe"], detached: true });
    let readyDone!: () => void;
    let readyFail!: (error: Error) => void;
    this.ready = new Promise<void>((done, fail) => { readyDone = done; readyFail = fail; });
    this.child.stdout.on("data", (chunk: Buffer) => {
      this.tail += chunk.toString("utf8");
      for (let at = this.tail.indexOf("\n"); at >= 0; at = this.tail.indexOf("\n")) {
        const line = this.tail.slice(0, at);
        this.tail = this.tail.slice(at + 1);
        if (!line.trim()) continue;
        let message: ControlMessage;
        try { message = JSON.parse(line) as ControlMessage; } catch { continue; }
        if (message.type === "ready" && message.port) { this.port = message.port; readyDone(); }
        if (message.type === "response" && message.id) {
          const waiter = this.pending.get(message.id);
          if (!waiter) continue;
          this.pending.delete(message.id);
          if (message.ok) waiter.resolve(message.result); else waiter.reject(new Error(message.error?.message ?? "Engine command failed."));
        }
      }
    });
    this.child.stderr.on("data", (chunk: Buffer) => { this.stderr = `${this.stderr}${chunk.toString("utf8")}`.slice(-4000); });
    this.child.once("exit", () => {
      this.exited = true;
      readyFail(new Error(`The engine exited: ${this.stderr.slice(-400)}`));
      for (const waiter of this.pending.values()) waiter.reject(new Error("The engine exited."));
      this.pending.clear();
    });
    this.child.stdin.write(`${JSON.stringify({ type: "hello", protocol: 1, token: this.token, options: {
      home: "/nonexistent", stateDirectory, idleUnloadSeconds: 0, promptReuse: false,
      libraryFolders: [{ id: "engine-build", path: modelFolder }] } })}\n`);
  }

  static async start(binary: string, modelPath: string): Promise<EngineProcess> {
    const state = await mkdtemp(join(tmpdir(), "orvlet-engine-build-"));
    const engine = new EngineProcess(binary, state, dirname(resolve(modelPath)));
    const timer = setTimeout(() => engine.child.kill("SIGKILL"), 60_000);
    try { await engine.ready; } finally { clearTimeout(timer); }
    return engine;
  }

  get pid(): number { return this.child.pid ?? -1; }

  command(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    const id = randomUUID();
    return new Promise((done, fail) => {
      this.pending.set(id, { resolve: done, reject: fail });
      this.child.stdin.write(`${JSON.stringify({ type: "request", id, method, params })}\n`);
    });
  }

  /** Loads the checkpoint by path with exactly the candidate profile; returns the engine's model id. */
  async load(modelPath: string, profile: EngineProfile): Promise<{ modelId: string; seconds: number }> {
    const models = await this.command("listModels", { refresh: true }) as Array<{ id: string; path?: string; format?: string }>;
    const model = models.find((entry) => entry.path && resolve(entry.path) === resolve(modelPath));
    if (!model) throw new Error("The engine did not list the frozen checkpoint folder.");
    const started = performance.now();
    await this.command("load", { model: model.id, ...profile });
    return { modelId: model.id, seconds: (performance.now() - started) / 1000 };
  }

  /** Ends the process group (end of input, then SIGTERM, then SIGKILL) and reports whether it is gone. */
  async stop(): Promise<boolean> {
    const pid = this.pid;
    if (!this.exited) {
      const exited = new Promise<void>((done) => this.child.once("exit", () => done()));
      this.child.stdin.end();
      const term = setTimeout(() => { try { process.kill(-pid, "SIGTERM"); } catch { /* gone */ } }, 5_000);
      const kill = setTimeout(() => { try { process.kill(-pid, "SIGKILL"); } catch { /* gone */ } }, 10_000);
      await exited;
      clearTimeout(term);
      clearTimeout(kill);
    }
    for (let index = 0; index < 50 && groupAlive(pid); index += 1) {
      if (index === 10) { try { process.kill(-pid, "SIGKILL"); } catch { /* gone */ } }
      await new Promise((done) => setTimeout(done, 100));
    }
    await rm(this.stateDirectory, { recursive: true, force: true });
    return !groupAlive(pid);
  }

  kill(): void {
    try { process.kill(-this.pid, "SIGKILL"); } catch { /* gone */ }
  }
}

/** Reads the generated kernel sources and checks each one against its reported SHA-256 (UTF-8). */
async function readKernelSources(engine: EngineProcess): Promise<EngineBuildKernelSource[]> {
  const result = await engine.command("fusedDecodeSources") as { kernels?: Array<{ name?: unknown; sha256?: unknown; bytes?: unknown; source?: unknown }> };
  const kernels = result?.kernels;
  if (!Array.isArray(kernels) || kernels.length === 0 || kernels.length > MAX_KERNELS) throw new Error("The engine reported no usable fused-decode kernels.");
  return kernels.map((kernel) => {
    const parsed = kernelSourceSchema.parse({ name: kernel.name, sha256: kernel.sha256, source: kernel.source });
    const actual = createHash("sha256").update(parsed.source, "utf8").digest("hex");
    if (actual !== parsed.sha256) throw new Error(`Kernel ${parsed.name} source does not match its reported SHA-256.`);
    if (typeof kernel.bytes === "number" && kernel.bytes !== Buffer.byteLength(parsed.source)) throw new Error(`Kernel ${parsed.name} size does not match its source.`);
    return parsed;
  });
}

function kernelDigests(sources: EngineBuildKernelSource[]): EngineBuildKernelDigest[] {
  return sources.map((item) => ({ name: item.name, sha256: item.sha256, bytes: Buffer.byteLength(item.source) }));
}

/** One streamed chat completion at temperature 0, timed by the client and by the engine's own timings. */
export function streamChat(port: number, token: string, modelId: string, workload: EngineBuildWorkload, signal: AbortSignal): Promise<EngineBuildSample> {
  const body = JSON.stringify({ model: modelId, messages: [{ role: "user", content: workload.prompt }], max_tokens: workload.maxTokens,
    temperature: 0, stream: true, stream_options: { include_usage: true } });
  return new Promise((done, fail) => {
    const started = performance.now();
    let first = -1;
    let text = "";
    let buffer = "";
    let usage: { prompt_tokens?: number; completion_tokens?: number } = {};
    let timings: { prompt_per_second?: number; predicted_per_second?: number } = {};
    let finishReason = "";
    const request = httpRequest({ host: "127.0.0.1", port, path: "/v1/chat/completions", method: "POST", signal,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "content-length": Buffer.byteLength(body) } }, (response) => {
      if (response.statusCode !== 200) {
        let error = "";
        response.on("data", (chunk: Buffer) => { error += chunk.toString("utf8"); });
        response.on("end", () => fail(new Error(`The engine answered ${response.statusCode}: ${error.slice(0, 400)}`)));
        return;
      }
      response.on("data", (chunk: Buffer) => {
        buffer += chunk.toString("utf8");
        for (let at = buffer.indexOf("\n\n"); at >= 0; at = buffer.indexOf("\n\n")) {
          const event = buffer.slice(0, at);
          buffer = buffer.slice(at + 2);
          const data = event.split("\n").filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trim()).join("");
          if (!data || data === "[DONE]") continue;
          const parsed = JSON.parse(data) as { choices?: Array<{ delta?: { content?: string; reasoning_content?: string }; finish_reason?: string | null }>;
            usage?: typeof usage; timings?: typeof timings };
          const choice = parsed.choices?.[0];
          const piece = `${choice?.delta?.reasoning_content ?? ""}${choice?.delta?.content ?? ""}`;
          if (piece && first < 0) first = performance.now();
          text += piece;
          if (choice?.finish_reason) finishReason = choice.finish_reason;
          if (parsed.usage) usage = parsed.usage;
          if (parsed.timings) timings = parsed.timings;
        }
      });
      response.on("end", () => {
        const total = performance.now() - started;
        done({ text, outputTokens: usage.completion_tokens ?? 0, promptTokens: usage.prompt_tokens ?? 0,
          ttftMs: first < 0 ? total : first - started, totalMs: total,
          serverPrefillTokensPerSecond: timings.prompt_per_second ?? null, serverDecodeTokensPerSecond: timings.predicted_per_second ?? null,
          finishReason: finishReason || "unknown" });
      });
      response.on("error", fail);
    });
    request.on("error", fail);
    request.end(body);
  });
}

export class OrvletEngineBuildRuntime implements EngineBuildRuntimePort {
  async measure(request: EngineBuildMeasureRequest): Promise<{ measurement: EngineBuildMeasurement; processTreeEnded: boolean }> {
    const engine = await EngineProcess.start(request.engineBinary, request.modelPath);
    const onAbort = () => engine.kill();
    request.signal.addEventListener("abort", onAbort, { once: true });
    try {
      if (request.signal.aborted) throw new Error("The attempt was cancelled before the engine loaded.");
      const { modelId, seconds } = await engine.load(request.modelPath, request.profile);
      const kernelSources = request.profile.fusedDecode ? await readKernelSources(engine) : undefined;
      const workloads: EngineBuildMeasurement["workloads"] = [];
      for (const workload of request.workloads) {
        for (let index = 0; index < workload.warmups; index += 1) await streamChat(engine.port, engine.token, modelId, workload, request.signal);
        const samples: EngineBuildSample[] = [];
        for (let index = 0; index < workload.repetitions; index += 1) samples.push(await streamChat(engine.port, engine.token, modelId, workload, request.signal));
        workloads.push({ workloadId: workload.id, warmups: workload.warmups, samples });
      }
      const status = await engine.command("status") as { memory?: { mlxPeakBytes?: number; processFootprintBytes?: number | null };
        model?: { fusedDecode?: { fusedForwards?: number } } };
      const measurement: EngineBuildMeasurement = { loadSeconds: seconds, peakMemoryBytes: status.memory?.mlxPeakBytes ?? 0,
        footprintBytes: status.memory?.processFootprintBytes ?? null, workloads,
        ...(kernelSources ? { kernels: kernelDigests(kernelSources), fusedForwards: status.model?.fusedDecode?.fusedForwards ?? 0, kernelSources } : {}) };
      return { measurement, processTreeEnded: await engine.stop() };
    } catch (error) {
      const ended = await engine.stop();
      throw Object.assign(error instanceof Error ? error : new Error(String(error)), { processTreeEnded: ended });
    } finally {
      request.signal.removeEventListener("abort", onAbort);
    }
  }

  async serve(request: Omit<EngineBuildMeasureRequest, "workloads" | "deadlineMs">): Promise<EngineBuildServeHandle> {
    const engine = await EngineProcess.start(request.engineBinary, request.modelPath);
    try {
      const { modelId } = await engine.load(request.modelPath, request.profile);
      const kernels = request.profile.fusedDecode ? kernelDigests(await readKernelSources(engine)) : undefined;
      return { baseUrl: `http://127.0.0.1:${engine.port}/v1`, token: engine.token, modelId, ...(kernels ? { kernels } : {}),
        stop: async () => ({ processTreeEnded: await engine.stop() }) };
    } catch (error) {
      await engine.stop();
      throw error;
    }
  }
}
