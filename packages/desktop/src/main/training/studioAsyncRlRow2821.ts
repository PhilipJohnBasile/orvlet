/**
 * Asynchronous RL with a resident engine (row 2821, specs/model-studio-async-rl-row2821.md). The Orvlet Engine
 * generates rollouts (its own loopback endpoint, this window's token) while a long-lived Python trainer updates a
 * LoRA adapter on the previous batch; every finished update is added to the adapter library as a new adapter and
 * later rollouts select it with the engine's request-level `lora`. Nothing is sent anywhere else.
 */
import { randomUUID } from "node:crypto";
import { cp, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isOrvletEngineBaseUrl, type OrvletEngineEndpoint } from "@orvlet/shared/orvlet-engine";
import { asyncRlRecordSchema, groupAdvantages, overlapReward, overlapSeconds, presetHyperparameters, type AsyncRlRecord, type StartAsyncRlRequest } from "@orvlet/shared/train-and-export";
import { StudioJsonStore } from "./studioJsonStore.js";
import { sha256File } from "./trainingData.js";
import { trainingChildEnvironment, type StartTrainingProcess, type TrainingProcess } from "./trainingProcess.js";

export interface AsyncRlDeps {
  readonly root: string;
  readonly adaptersRoot: string;
  readonly now: () => number;
  readonly python: string;
  readonly workerScript: string;
  readonly env: NodeJS.ProcessEnv;
  readonly startProcess: StartTrainingProcess;
  readonly modelId: string;
  readonly modelPath: string;
  readonly engineEndpoint: () => Promise<OrvletEngineEndpoint>;
  readonly fetch?: typeof fetch;
  /** Studio S-7: an audited verifier that scores each rollout (pass is 1) instead of the overlap with the reference. */
  readonly verifier?: { readonly verify: (sample: unknown) => Promise<boolean>; readonly auditId: string; readonly falsePositiveRate: number | null; readonly networkDenied: boolean; readonly close: () => Promise<void> };
  readonly logger: { warn(message: string): void };
}

interface Row { prompt: string; completion: string }
interface Update { step: number; skipped: boolean; loss: number | null; directory?: string }
const REQUEST_TIMEOUT_MS = 120_000;

export function parseRlRows(text: string): Row[] {
  const rows: Row[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const value = JSON.parse(line) as { prompt?: unknown; completion?: unknown; messages?: { role?: string; content?: unknown }[] };
      const user = value.messages?.find((m) => m.role === "user")?.content;
      const assistant = value.messages?.find((m) => m.role === "assistant")?.content;
      const prompt = typeof value.prompt === "string" ? value.prompt : user;
      const completion = typeof value.completion === "string" ? value.completion : assistant;
      if (typeof prompt === "string" && typeof completion === "string" && prompt.trim() && completion.trim()) rows.push({ prompt, completion });
    } catch { /* skipped: not a row */ }
  }
  return rows;
}

export class AsyncRlRunner {
  private readonly store: StudioJsonStore<AsyncRlRecord>;
  private readonly live = new Map<string, { child: TrainingProcess; abort: AbortController }>();

  constructor(file: string) {
    this.store = new StudioJsonStore(file, asyncRlRecordSchema);
  }

  async list(): Promise<AsyncRlRecord[]> {
    const records = await this.store.load();
    if (records.some((record) => record.state === "running" && !this.live.has(record.id))) {
      return this.store.update((all) => all.map((record) => (record.state === "running" && !this.live.has(record.id) ? { ...record, state: "interrupted" as const } : record)));
    }
    return records;
  }

  busy(): boolean { return this.live.size > 0; }

  stop(runId: string): void {
    const run = this.live.get(runId);
    if (!run) throw new Error("This run is not active.");
    run.abort.abort(new Error("The run was stopped."));
    void run.child.stop({ request: JSON.stringify({ op: "stop" }), graceMs: 2_000, killMs: 1_000 });
  }

  private async patch(id: string, change: (record: AsyncRlRecord) => AsyncRlRecord) {
    await this.store.update((all) => all.map((record) => (record.id === id ? change(record) : record))).catch(() => undefined);
  }

  async start(request: StartAsyncRlRequest, deps: AsyncRlDeps): Promise<AsyncRlRecord> {
    const rows = parseRlRows(await readFile(request.datasetPath, "utf8"));
    const trainRows = rows.slice(0, rows.length - request.heldOutRows);
    if (trainRows.length < request.promptsPerBatch || rows.length < request.heldOutRows + 2) throw new Error(`The dataset needs at least ${request.heldOutRows + request.promptsPerBatch} {prompt, completion} rows (it has ${rows.length}).`);
    const id = randomUUID();
    const directory = join(deps.root, id);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const record: AsyncRlRecord = { id, at: deps.now(), name: request.name, model: deps.modelId, state: "running", pipelined: request.pipelined, totalBatches: request.batches, ...(deps.verifier ? { reward: { kind: "verifier" as const, auditId: deps.verifier.auditId, ...(deps.verifier.falsePositiveRate !== null ? { falsePositiveRate: deps.verifier.falsePositiveRate } : {}), networkDenied: deps.verifier.networkDenied } } : { reward: { kind: "overlap" as const } }), rollouts: [], updates: [] };
    await this.store.update((all) => [record, ...all].slice(0, 30));
    const abort = new AbortController();
    const waiters = new Map<number, (update: Update) => void>();
    const failures: string[] = [];
    let ready: () => void = () => undefined;
    const readyPromise = new Promise<void>((resolve) => { ready = resolve; });
    const configFile = join(directory, "rl-train.json");
    await writeFile(configFile, JSON.stringify({ modelPath: deps.modelPath, rank: request.rank, learningRate: request.learningRate, seed: request.seed, numLayers: 8 }), { mode: 0o600 });
    const child = deps.startProcess({
      command: deps.python, args: ["-E", "-s", "-B", deps.workerScript, "rl-train", configFile], cwd: directory, env: trainingChildEnvironment(deps.env), logFile: join(directory, "worker.log"),
      onLine: (line) => {
        try {
          const event = JSON.parse(line) as { event?: string; message?: string; step?: number; skipped?: boolean; loss?: number | null; outDirectory?: string };
          if (event.event === "rlReady") ready();
          else if (event.event === "rlUpdated" && event.step !== undefined) waiters.get(event.step)?.({ step: event.step, skipped: Boolean(event.skipped), loss: event.loss ?? null, ...(event.outDirectory ? { directory: event.outDirectory } : {}) });
          else if (event.event === "error" && event.message) { failures.push(event.message); abort.abort(new Error(event.message)); ready(); }
        } catch { /* not a protocol line */ }
      },
    });
    this.live.set(id, { child, abort });
    void child.exited.then((exit) => { if (!abort.signal.aborted && exit.code !== 0) { failures.push(exit.spawnError ?? `The trainer exited with ${exit.code ?? exit.signal}.`); abort.abort(new Error(failures[0])); ready(); } });
    void this.run({ id, request, deps, directory, trainRows, heldOut: rows.slice(-request.heldOutRows), child, abort, waiters, readyPromise, failures });
    return record;
  }

  private async run(ctx: { id: string; request: StartAsyncRlRequest; deps: AsyncRlDeps; directory: string; trainRows: Row[]; heldOut: Row[]; child: TrainingProcess; abort: AbortController; waiters: Map<number, (update: Update) => void>; readyPromise: Promise<void>; failures: string[] }) {
    const { id, request, deps, directory, trainRows, heldOut, child, abort, waiters, failures } = ctx;
    const started = deps.now();
    const fetchImpl = deps.fetch ?? fetch;
    const versions = new Map<number, string>(); // policy version -> library adapter id
    let latest = 0;
    const adapterId = (version: number) => `${request.name}-s${version}`;
    const generate = async (prompt: string, version: number, temperature: number): Promise<string> => {
      const endpoint = await deps.engineEndpoint();
      if (!isOrvletEngineBaseUrl(endpoint.baseUrl)) throw new Error("Rollouts need this window's local Orvlet Engine.");
      const headers = { Authorization: `Bearer ${endpoint.token}`, "Content-Type": "application/json" };
      const body: Record<string, unknown> = { model: deps.modelId, messages: [{ role: "user", content: prompt }], max_tokens: request.maxTokens, temperature, stream: false };
      if (version > 0) {
        const listing = await fetchImpl(`${endpoint.baseUrl.replace(/\/v1$/u, "")}/lora-adapters`, { headers, signal: AbortSignal.any([abort.signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]), redirect: "error" });
        const entries = (await listing.json().catch(() => [])) as { id?: number; path?: string }[];
        const entry = Array.isArray(entries) ? entries.find((item) => item.path === versions.get(version)) : undefined;
        if (!entry || typeof entry.id !== "number") throw new Error(`The Engine does not list the adapter for policy version ${version} yet.`);
        body.lora = [{ id: entry.id, scale: 1 }];
      }
      const response = await fetchImpl(`${endpoint.baseUrl}/chat/completions`, { method: "POST", headers, body: JSON.stringify(body), redirect: "error", signal: AbortSignal.any([abort.signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]) });
      if (!response.ok) { await response.body?.cancel(); throw new Error(`The Engine refused a rollout (${response.status}).`); }
      const payload = (await response.json()) as { choices?: { message?: { content?: string } }[] };
      return payload.choices?.[0]?.message?.content ?? "";
    };
    const rollouts = async (batch: number) => {
      const version = latest;
      const startedAt = deps.now();
      await this.patch(id, (r) => ({ ...r, rollouts: [...r.rollouts, { batch, policyVersion: version, ...(version > 0 ? { adapterId: versions.get(version) } : {}), samples: 0, start: startedAt }] }));
      const prompts = Array.from({ length: request.promptsPerBatch }, (_, i) => trainRows[(batch * request.promptsPerBatch + i) % trainRows.length]!);
      const jobs = prompts.flatMap((row) => Array.from({ length: request.groupSize }, () => row));
      const completions: string[] = Array.from({ length: jobs.length }, () => "");
      let next = 0;
      await Promise.all(Array.from({ length: 4 }, async () => { for (;;) { const i = next++; if (i >= jobs.length) return; completions[i] = await generate(jobs[i]!.prompt, version, request.temperature); } }));
      const rewards = await Promise.all(jobs.map((row, i) => reward(row, completions[i]!)));
      const grouped = prompts.map((_, p) => rewards.slice(p * request.groupSize, (p + 1) * request.groupSize));
      const advantages = groupAdvantages(grouped).flat();
      const meanReward = rewards.reduce((a, b) => a + b, 0) / rewards.length;
      await this.patch(id, (r) => ({ ...r, rollouts: r.rollouts.map((item) => (item.batch === batch ? { ...item, end: deps.now(), samples: jobs.length, meanReward } : item)) }));
      return jobs.map((row, i) => ({ prompt: row.prompt, completion: completions[i]!, advantage: advantages[i]! }));
    };
    let verifierErrors = 0;
    const reward = async (row: Row, completion: string): Promise<number> => {
      if (!deps.verifier) return overlapReward(completion, row.completion);
      // A verifier that errors fails the rollout; it is never counted as a pass.
      let errored = false;
      const passed = await deps.verifier.verify({ prompt: row.prompt, completion, expected: row.completion }).catch(() => { errored = true; return false; });
      if (errored) { verifierErrors += 1; await this.patch(id, (r) => ({ ...r, reward: { ...(r.reward ?? { kind: "verifier" as const }), verifierErrors } })); }
      return passed ? 1 : 0;
    };
    const scoreHeldOut = async (version: number) => {
      const scores: number[] = [];
      for (const row of heldOut) scores.push(await reward(row, await generate(row.prompt, version, 0.1)));
      return scores.reduce((a, b) => a + b, 0) / scores.length;
    };
    const admit = async (step: number, from: string) => {
      const staging = join(deps.adaptersRoot, `.partial-rl-${randomUUID()}`);
      await mkdir(deps.adaptersRoot, { recursive: true, mode: 0o700 });
      await cp(from, staging, { recursive: true });
      const hyperparameters = { ...presetHyperparameters("quick"), rank: request.rank, learningRate: request.learningRate, numLayers: 8, iterations: step };
      await writeFile(join(staging, ".orvlet-adapter.json"), JSON.stringify({
        format: "orvlet.adapter", version: 1, id: adapterId(step), name: adapterId(step), baseModel: deps.modelId, datasetName: `async RL on ${request.datasetPath.split("/").at(-1)}`, datasetSHA256: await sha256File(request.datasetPath),
        trainExamples: trainRows.length, validExamples: heldOut.length, hyperparameters, iterations: step, finalTrainLoss: null, finalValidLoss: null, peakMemoryBytes: null, trainedSeconds: null, tokensPerSecond: null, mlxLm: null, python: null,
        createdAt: deps.now(), adapterSHA256: await sha256File(join(staging, "adapters.safetensors")), asyncRl: { run: id, policyVersion: step },
      }, null, 1));
      await rename(staging, join(deps.adaptersRoot, adapterId(step))).catch(async (error: unknown) => { await rm(staging, { recursive: true, force: true }); throw error; });
    };
    const submit = (step: number, samples: unknown[]): Promise<void> => {
      const startedAt = deps.now();
      void this.patch(id, (r) => ({ ...r, updates: [...r.updates, { step, start: startedAt }] }));
      const done = new Promise<Update>((resolve) => waiters.set(step, resolve));
      child.send(JSON.stringify({ op: "update", step, outDirectory: join(directory, "stage", `s${step}`), samples }));
      return done.then(async (update) => {
        if (!update.skipped && update.directory) { await admit(step, update.directory); versions.set(step, adapterId(step)); latest = step; }
        await this.patch(id, (r) => ({ ...r, updates: r.updates.map((item) => (item.step === step ? { ...item, end: deps.now(), loss: update.loss, ...(update.skipped ? { skipped: true } : { adapterId: adapterId(step) }) } : item)) }));
      });
    };
    try {
      await ctx.readyPromise;
      if (abort.signal.aborted) throw abort.signal.reason;
      const base = await scoreHeldOut(0);
      await this.patch(id, (r) => ({ ...r, heldOut: { rows: heldOut.length, base } }));
      let pending: Promise<void> = Promise.resolve();
      for (let batch = 0; batch < request.batches; batch += 1) {
        if (!request.pipelined) await pending;
        const samples = await rollouts(batch);
        if (abort.signal.aborted) throw abort.signal.reason;
        const previous = pending;
        pending = previous.then(() => submit(batch + 1, samples));
        if (!request.pipelined) await pending;
      }
      await pending;
      if (abort.signal.aborted) throw abort.signal.reason;
      const final = await scoreHeldOut(latest);
      const finalId = latest > 0 ? request.name : undefined;
      for (const [version, library] of versions) {
        if (version === latest) await rename(join(deps.adaptersRoot, library), join(deps.adaptersRoot, request.name)).then(async () => {
          const file = join(deps.adaptersRoot, request.name, ".orvlet-adapter.json");
          await writeFile(file, JSON.stringify({ ...(JSON.parse(await readFile(file, "utf8")) as object), id: request.name, name: request.name }, null, 1));
        });
        else await rm(join(deps.adaptersRoot, library), { recursive: true, force: true });
      }
      await this.patch(id, (r) => {
        const next = { ...r, state: "completed" as const, seconds: (deps.now() - started) / 1000, heldOut: { rows: heldOut.length, ...(r.heldOut?.base !== undefined ? { base: r.heldOut.base } : {}), final, ...(finalId ? { finalAdapterId: finalId } : {}) } };
        return { ...next, overlapSeconds: overlapSeconds(next) };
      });
    } catch (error) {
      const message = (failures[0] ?? (error instanceof Error ? error.message : String(error))).slice(0, 1000);
      for (const library of versions.values()) await rm(join(deps.adaptersRoot, library), { recursive: true, force: true }).catch(() => undefined);
      await this.patch(id, (r) => ({ ...r, state: abort.signal.aborted && failures.length === 0 ? "stopped" : "failed", error: message, seconds: (deps.now() - started) / 1000, overlapSeconds: overlapSeconds(r) }));
      deps.logger.warn(`Async RL ${id} ended: ${message}`);
    } finally {
      await deps.verifier?.close().catch(() => undefined);
      this.live.delete(id);
      void child.stop({ request: JSON.stringify({ op: "stop" }), graceMs: 2_000, killMs: 1_000 });
      await rm(directory, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}
