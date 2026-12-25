/**
 * OpenAI-compatible fine-tuning API (row 2813, specs/model-studio-finetune-api-row2813.md): files and fine-tuning jobs on a
 * loopback port, bearer keys of its own (hashed, shown once). Every job is an ordinary Orvlet training job started through the
 * supervisor, so its licence gate, busy checks and power policy still apply. Nothing listens until the user turns it on.
 */
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import {
  mapOpenAiHyperparameters,
  openAiError,
  openAiStatus,
  presetHyperparameters,
  validateTrainingDataset,
  type FineTuneApiView,
  type TrainingJob,
  type TrainingRequest,
  type TrainingResult,
} from "@orvlet/shared/train-and-export";
import { StudioJsonStore } from "./studioJsonStore.js";

const keySchema = z.object({ id: z.string(), name: z.string(), sha256: z.string(), createdAt: z.number(), lastUsedAt: z.number().optional() });
const fileSchema = z.object({ id: z.string(), filename: z.string(), bytes: z.number(), createdAt: z.number(), examples: z.number(), path: z.string() });
const jobSchema = z.object({ id: z.string(), trainingJobId: z.string(), file: z.string(), model: z.string(), suffix: z.string().optional(), createdAt: z.number(), hyperparameters: z.object({ n_epochs: z.number(), batch_size: z.number(), learning_rate_multiplier: z.number() }) });
const stateSchema = z.object({ id: z.literal("state"), enabled: z.boolean() });
const MAX_BODY = 64 * 1024 * 1024;

interface Deps {
  readonly root: string;
  readonly now: () => number;
  handle(request: TrainingRequest): Promise<TrainingResult>;
  jobs(): readonly TrainingJob[];
  models(): Promise<readonly { id: string; name: string }[]>;
  logger: { warn(message: string): void };
}

class HttpError extends Error {
  constructor(readonly status: number, message: string, readonly type = "invalid_request_error", readonly code: string | null = null) { super(message); }
}

export class FineTuneApi {
  private readonly keys: StudioJsonStore<z.infer<typeof keySchema>>;
  private readonly files: StudioJsonStore<z.infer<typeof fileSchema>>;
  private readonly jobsStore: StudioJsonStore<z.infer<typeof jobSchema>>;
  private readonly state: StudioJsonStore<z.infer<typeof stateSchema>>;
  private server: Server | undefined;
  private baseUrl: string | undefined;

  constructor(private readonly deps: Deps) {
    this.keys = new StudioJsonStore(join(deps.root, "finetune-api-keys.json"), keySchema);
    this.files = new StudioJsonStore(join(deps.root, "openai-files.json"), fileSchema);
    this.jobsStore = new StudioJsonStore(join(deps.root, "openai-jobs.json"), jobSchema);
    this.state = new StudioJsonStore(join(deps.root, "finetune-api.json"), stateSchema);
  }

  /** Starts the server again after an app restart when the user had turned it on. */
  async resume(): Promise<void> { if ((await this.state.load())[0]?.enabled) await this.listen().catch((error: unknown) => this.deps.logger.warn(`Fine-tuning API: ${error instanceof Error ? error.message : String(error)}`)); }
  async dispose(): Promise<void> { await new Promise<void>((resolve) => (this.server ? this.server.close(() => resolve()) : resolve())); this.server = undefined; this.baseUrl = undefined; }

  async view(newKey?: string): Promise<FineTuneApiView> {
    const keys = (await this.keys.load()).map(({ id, name, createdAt, lastUsedAt }) => ({ id, name, createdAt, ...(lastUsedAt !== undefined ? { lastUsedAt } : {}) }));
    return { enabled: Boolean(this.server), ...(this.baseUrl ? { baseUrl: this.baseUrl } : {}), keys, ...(newKey ? { newKey } : {}) };
  }

  async setEnabled(enabled: boolean): Promise<FineTuneApiView> {
    if (enabled) await this.listen(); else await this.dispose();
    await this.state.update(() => [{ id: "state" as const, enabled }]);
    return this.view();
  }

  async createKey(name: string): Promise<FineTuneApiView> {
    const id = `ftk_${randomBytes(8).toString("hex")}`;
    const key = `orvlet-ft-${randomBytes(32).toString("hex")}`;
    await this.keys.update((all) => [...all, { id, name, sha256: createHash("sha256").update(key).digest("hex"), createdAt: this.deps.now() }].slice(-20));
    return this.view(key);
  }

  async revokeKey(id: string): Promise<FineTuneApiView> { await this.keys.update((all) => all.filter((key) => key.id !== id)); return this.view(); }

  private async listen(): Promise<void> {
    if (this.server) return;
    const server = createServer((req, res) => void this.route(req, res));
    await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("The server has no address.");
    this.server = server;
    this.baseUrl = `http://127.0.0.1:${address.port}/v1`;
  }

  private async authorize(req: IncomingMessage): Promise<void> {
    const bearer = /^Bearer (\S+)$/u.exec(req.headers.authorization ?? "")?.[1];
    if (!bearer) throw new HttpError(401, "You must provide an API key as a Bearer token.", "invalid_request_error", "missing_api_key");
    const digest = Buffer.from(createHash("sha256").update(bearer).digest("hex"), "hex");
    const record = (await this.keys.load()).find((key) => { const known = Buffer.from(key.sha256, "hex"); return known.length === digest.length && timingSafeEqual(known, digest); });
    if (!record) throw new HttpError(401, "Incorrect API key provided.", "invalid_request_error", "invalid_api_key");
    await this.keys.update((all) => all.map((key) => (key.id === record.id ? { ...key, lastUsedAt: this.deps.now() } : key)));
  }

  private async body(req: IncomingMessage): Promise<Buffer> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) { size += (chunk as Buffer).length; if (size > MAX_BODY) throw new HttpError(413, "The request is larger than 64 MiB."); chunks.push(chunk as Buffer); }
    return Buffer.concat(chunks);
  }

  private async route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const send = (status: number, value: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(value)); };
    try {
      if (req.socket.remoteAddress !== "127.0.0.1" && req.socket.remoteAddress !== "::ffff:127.0.0.1") throw new HttpError(403, "Loopback only.");
      await this.authorize(req);
      const url = new URL(req.url ?? "/", "http://localhost");
      const path = url.pathname.replace(/\/+$/u, "");
      const method = req.method ?? "GET";
      if (method === "POST" && path === "/v1/files") return send(200, await this.uploadFile(req));
      let match = /^\/v1\/files\/(file-[0-9a-f]{24})$/u.exec(path);
      if (match && method === "GET") return send(200, this.fileObject(await this.fileOf(match[1]!)));
      if (method === "POST" && path === "/v1/fine_tuning/jobs") return send(200, await this.createJob(await this.body(req)));
      if (method === "GET" && path === "/v1/fine_tuning/jobs") return send(200, { object: "list", data: await Promise.all((await this.jobsStore.load()).map((job) => this.jobObject(job))), has_more: false });
      match = /^\/v1\/fine_tuning\/jobs\/(ftjob-[a-z0-9-]+)(\/cancel)?$/u.exec(path);
      if (match) {
        const job = (await this.jobsStore.load()).find((item) => item.id === match![1]);
        if (!job) throw new HttpError(404, `No fine-tuning job with id ${match[1]}.`, "invalid_request_error", "job_not_found");
        if (method === "GET" && !match[2]) return send(200, await this.jobObject(job));
        if (method === "POST" && match[2]) { await this.deps.handle({ op: "stop", jobId: job.trainingJobId }); return send(200, await this.jobObject(job)); }
      }
      throw new HttpError(404, `Unknown route ${method} ${path}.`, "invalid_request_error", "unknown_route");
    } catch (error) {
      if (error instanceof HttpError) return send(error.status, openAiError(error.message, error.type, error.code));
      this.deps.logger.warn(`Fine-tuning API: ${error instanceof Error ? error.message : String(error)}`);
      return send(500, openAiError("The request failed.", "server_error"));
    }
  }

  private fileObject(file: z.infer<typeof fileSchema>) { return { id: file.id, object: "file", bytes: file.bytes, created_at: Math.floor(file.createdAt / 1000), filename: file.filename, purpose: "fine-tune", status: "processed" }; }
  private async fileOf(id: string) {
    const file = (await this.files.load()).find((item) => item.id === id);
    if (!file) throw new HttpError(404, `No such file: ${id}.`, "invalid_request_error", "file_not_found");
    return file;
  }

  private async uploadFile(req: IncomingMessage) {
    const type = /boundary=(?:"([^"]+)"|([^;]+))/u.exec(req.headers["content-type"] ?? "");
    if (!type) throw new HttpError(400, "Upload with multipart/form-data.", "invalid_request_error", "invalid_content_type");
    const boundary = Buffer.from(`--${type[1] ?? type[2]}`);
    const raw = await this.body(req);
    let purpose = "";
    let filename = "training.jsonl";
    let content: Buffer | undefined;
    let at = raw.indexOf(boundary);
    while (at >= 0) {
      const next = raw.indexOf(boundary, at + boundary.length);
      if (next < 0) break;
      const part = raw.subarray(at + boundary.length + 2, next - 2);
      const split = part.indexOf("\r\n\r\n");
      const head = part.subarray(0, split).toString("utf8");
      const value = part.subarray(split + 4);
      const name = /name="([^"]+)"/u.exec(head)?.[1];
      if (name === "purpose") purpose = value.toString("utf8").trim();
      if (name === "file") { content = value; filename = /filename="([^"]*)"/u.exec(head)?.[1] || filename; }
      at = next;
    }
    if (purpose !== "fine-tune") throw new HttpError(400, "Only purpose=fine-tune files are accepted.", "invalid_request_error", "invalid_purpose");
    if (!content) throw new HttpError(400, "No file was sent.", "invalid_request_error", "missing_file");
    const validation = validateTrainingDataset(content.toString("utf8"));
    if (!validation.ok) throw new HttpError(400, `The file is not valid training data: line ${validation.errors[0]?.line}: ${validation.errors[0]?.message}`, "invalid_request_error", "invalid_file_format");
    if (validation.format === "preference") throw new HttpError(400, "Preference pair files are not supported here; send chat, completion or text data.", "invalid_request_error", "invalid_file_format");
    const id = `file-${randomBytes(12).toString("hex")}`;
    await mkdir(join(this.deps.root, "openai-files"), { recursive: true, mode: 0o700 });
    const path = join(this.deps.root, "openai-files", `${id}.jsonl`);
    await writeFile(`${path}.partial`, content, { mode: 0o600 });
    await rename(`${path}.partial`, path);
    const record = { id, filename, bytes: content.length, createdAt: this.deps.now(), examples: validation.examples, path };
    await this.files.update((all) => [...all, record].slice(-200));
    return this.fileObject(record);
  }

  private async createJob(raw: Buffer) {
    let body: { training_file?: unknown; model?: unknown; suffix?: unknown; hyperparameters?: Record<string, unknown>; validation_file?: unknown };
    try { body = JSON.parse(raw.toString("utf8")) as typeof body; } catch { throw new HttpError(400, "The body is not valid JSON.", "invalid_request_error", "invalid_json"); }
    if (typeof body.training_file !== "string") throw new HttpError(400, "training_file is required.", "invalid_request_error", "missing_training_file");
    if (typeof body.model !== "string") throw new HttpError(400, "model is required.", "invalid_request_error", "missing_model");
    if (body.validation_file !== undefined && body.validation_file !== null) throw new HttpError(400, "validation_file is not supported: Orvlet holds out part of the training file itself.", "invalid_request_error", "unsupported_parameter");
    const file = await this.fileOf(body.training_file);
    const models = await this.deps.models();
    const model = models.find((item) => item.id === body.model || item.name === body.model);
    if (!model) throw new HttpError(404, `The model ${String(body.model)} is not a local model.`, "invalid_request_error", "model_not_found");
    const hp = mapOpenAiHyperparameters(body.hyperparameters as never, file.examples);
    const suffix = typeof body.suffix === "string" ? body.suffix.toLowerCase().replace(/[^a-z0-9-]+/gu, "-").replace(/^-+|-+$/gu, "").slice(0, 20) : "";
    const name = `ft-${suffix || "job"}-${randomUUID().slice(0, 6)}`;
    const base = presetHyperparameters("quick");
    const started = await this.deps.handle({
      op: "startTraining", model: model.id, datasetPath: file.path, name,
      hyperparameters: { ...base, iterations: hp.iterations, batchSize: hp.batchSize, learningRate: hp.learningRate, saveEvery: Math.max(1, Math.min(hp.iterations, 50)), stepsPerEval: Math.max(1, Math.min(hp.iterations, 25)) },
    });
    if (!started.ok || !started.jobId) throw new HttpError(400, started.error ?? "The job did not start.", "invalid_request_error", "job_not_started");
    const record = { id: `ftjob-${started.jobId}`, trainingJobId: started.jobId, file: file.id, model: model.id, ...(suffix ? { suffix } : {}), createdAt: this.deps.now(), hyperparameters: { n_epochs: hp.epochs, batch_size: hp.batchSize, learning_rate_multiplier: hp.learningRate / 1e-4 } };
    await this.jobsStore.update((all) => [record, ...all].slice(0, 200));
    return this.jobObject(record);
  }

  private async jobObject(job: z.infer<typeof jobSchema>) {
    const live = this.deps.jobs().find((item) => item.id === job.trainingJobId);
    const status = live ? openAiStatus(live.state) : "failed";
    const adapter = live?.state === "completed" ? live.id : null;
    return {
      id: job.id, object: "fine_tuning.job", model: job.model, created_at: Math.floor(job.createdAt / 1000), finished_at: live && ["completed", "failed", "stopped"].includes(live.state) ? Math.floor((live.updatedAt ?? job.createdAt) / 1000) : null,
      fine_tuned_model: adapter ? `ft:${job.model}:${job.suffix ?? "job"}:${adapter}` : null, organization_id: "local", status, training_file: job.file, validation_file: null, result_files: [], trained_tokens: null,
      hyperparameters: job.hyperparameters, error: status === "failed" ? { code: "training_failed", message: live?.detail ?? "The job failed or is no longer known.", param: null } : null,
      integrations: [], seed: 0, estimated_finish: null, metadata: { orvlet_job: job.trainingJobId, orvlet_adapter: adapter },
    };
  }
}
