// Local video jobs of `orvlet serve` (specs/local-video-endpoint.md, row 1630; long clips in windows,
// specs/video-long-windows.md, row 1634). The single owner of every job's state: one JSON file per job
// under `<serve state>/videos/<id>/`, written atomically. Jobs run one at a time on a local video-model
// command route the user declared; nothing is sent to a hosted service, nothing is downloaded, and
// nothing is retried without an explicit retry request.
import { randomBytes } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { CommandRouteConfig } from "@orvlet/shared/movie-command-routes";
import { ensurePrivateDir, writeJsonFileAtomic } from "../serve/file-io.js";
import { composeWindows } from "./compose-windows.js";
import { runVideoTool, ToolRunError } from "./run-tool.js";
import { planFromJob, planRequest, readVideoRoutes } from "./video-job-plan.js";
import {
  gib,
  readMeasuredMemory,
  recordMeasuredMemory,
  sha256File,
  systemMemory,
  VIDEO_ID,
  VideoJobError,
  type CreateVideoInput,
  type MemoryAdmission,
  type MemoryProbe,
  type VideoJob,
  type WindowRecord,
} from "./video-job-types.js";

export { VideoJobError, type CreateVideoInput, type VideoJob };

interface Running {
  id: string;
  controller: AbortController;
  /** Settles when this job's run has ended (its state is saved). */
  done: Promise<void>;
}

export interface ServeVideoJobsOptions {
  /** `<serve state>/videos` */
  root: string;
  /** The movie command route file (`~/.orvlet/movie-routes/v1/routes.json`). */
  routesFile: string;
  env: NodeJS.ProcessEnv;
  ffmpeg?: string;
  ffprobe?: string;
  memory?: MemoryProbe;
  log?: (line: string) => void;
}

const nowSeconds = () => Math.floor(Date.now() / 1000);

export class ServeVideoJobs {
  private readonly jobs = new Map<string, VideoJob>();
  private readonly queue: string[] = [];
  private running: Running | null = null;
  private loaded: Promise<void> | null = null;
  private closing = false;

  constructor(private readonly options: ServeVideoJobsOptions) {}

  private dir(id: string): string {
    return join(this.options.root, id);
  }

  /** Loads jobs once; a job that was queued or running when the server stopped is failed `interrupted`. */
  init(): Promise<void> {
    this.loaded ??= (async () => {
      await ensurePrivateDir(this.options.root);
      for (const entry of await readdir(this.options.root, { withFileTypes: true })) {
        if (!entry.isDirectory() || !VIDEO_ID.test(entry.name)) continue;
        const text = await readFile(join(this.options.root, entry.name, "job.json"), "utf8").catch(() => null);
        let job: VideoJob;
        try {
          job = JSON.parse(text ?? "") as VideoJob;
        } catch {
          continue;
        }
        if (job.id !== entry.name) continue;
        if (job.status === "queued" || job.status === "in_progress") {
          for (const window of job.orvlet.windows) if (window.status === "running") window.status = "pending";
          job.status = "failed";
          job.error = { code: "interrupted", message: "The server stopped while this video was being made; finished windows were kept. Retry to continue." };
          job.orvlet.estimatedSecondsRemaining = null;
          await this.save(job);
        }
        this.jobs.set(job.id, job);
      }
    })();
    return this.loaded;
  }

  private async save(job: VideoJob): Promise<void> {
    await writeJsonFileAtomic(join(this.dir(job.id), "job.json"), job);
  }

  /** The user's declared local video-model routes (re-read on every call). */
  routes(): Promise<{ routes: CommandRouteConfig[]; problem?: string }> {
    return readVideoRoutes(this.options.routesFile);
  }

  private async admission(route: CommandRouteConfig): Promise<{ admission: MemoryAdmission; totalBytes: number }> {
    const memory = await (this.options.memory ?? systemMemory)();
    const measured = (await readMeasuredMemory(this.options.root))[route.id];
    const required = route.memoryBytes ?? measured ?? null;
    return {
      admission: { basis: route.memoryBytes ? "declared" : measured ? "measured" : "unknown", requiredBytes: required, availableBytes: memory.availableBytes, checkedAt: nowSeconds() },
      totalBytes: memory.totalBytes,
    };
  }

  async create(input: CreateVideoInput, owner: string): Promise<VideoJob> {
    await this.init();
    const { routes, problem } = await this.routes();
    const planned = planRequest(input, routes, this.options.routesFile, problem);
    const { route, plan } = planned;
    // At create, a route whose declared or measured need exceeds this Mac's memory can never run.
    const { admission, totalBytes } = await this.admission(route);
    if (admission.requiredBytes !== null && admission.requiredBytes > totalBytes) {
      throw new VideoJobError(507, "insufficient_memory", `${route.label} needs about ${gib(admission.requiredBytes)} GiB; this Mac has ${gib(totalBytes)} GiB.`);
    }
    const id = `video_${randomBytes(16).toString("hex")}`;
    const windows: WindowRecord[] = plan.windows.map((window) => ({
      index: window.index,
      frames: window.frames,
      conditionFrames: window.conditionFrames,
      startFrame: window.startFrame,
      seed: planned.seed + window.index,
      status: "pending",
      attempts: 0,
    }));
    const job: VideoJob = {
      id,
      object: "video",
      model: route.id,
      status: "queued",
      progress: 0,
      created_at: nowSeconds(),
      completed_at: null,
      expires_at: null,
      prompt: planned.prompt,
      seconds: String(Number((plan.totalFrames / planned.fps).toFixed(3))),
      size: `${planned.width}x${planned.height}`,
      error: null,
      remixed_from_video_id: null,
      orvlet: {
        owner,
        route: { id: route.id, label: route.label, model: route.model ?? null },
        fps: planned.fps,
        seed: planned.seed,
        totalFrames: plan.totalFrames,
        plan: planned.windowed ? { windowFrames: plan.windowFrames, overlapFrames: plan.overlapFrames, blendFrames: plan.blendFrames, windows: plan.windows.length } : null,
        windows,
        referenceSha256: planned.reference?.sha256 ?? null,
        ...(planned.keyframes.length > 0
          ? { keyframes: planned.keyframes.map((frame, position) => ({ frameIndex: frame.frameIndex, strength: frame.strength, mode: frame.mode, sha256: frame.sha256, file: `keyframe-${position}${frame.extension}` })) }
          : {}),
        memory: admission,
        startedAt: null,
        estimatedSecondsRemaining: null,
        attempt: 1,
        output: null,
      },
    };
    await ensurePrivateDir(this.dir(id));
    await mkdir(join(this.dir(id), "windows"), { recursive: true, mode: 0o700 });
    if (planned.reference) await writeFile(join(this.dir(id), `reference${planned.reference.extension}`), planned.reference.bytes, { mode: 0o600 });
    for (const [position, frame] of planned.keyframes.entries()) await writeFile(join(this.dir(id), `keyframe-${position}${frame.extension}`), frame.bytes, { mode: 0o600 });
    await this.save(job);
    this.jobs.set(id, job);
    this.enqueue(id);
    return job;
  }

  async list(): Promise<VideoJob[]> {
    await this.init();
    return [...this.jobs.values()].sort((left, right) => right.created_at - left.created_at);
  }

  async get(id: string): Promise<VideoJob> {
    await this.init();
    const job = VIDEO_ID.test(id) ? this.jobs.get(id) : undefined;
    if (!job) throw new VideoJobError(404, "not_found", `No video ${id}.`);
    return job;
  }

  async contentPath(id: string): Promise<string> {
    const job = await this.get(id);
    if (job.status !== "completed") throw new VideoJobError(409, "video_not_ready", `Video ${id} is ${job.status}; its content is available once it is completed.`);
    return join(this.dir(id), "video.mp4");
  }

  /** Stops a queued or running job; finished windows are kept for a retry. */
  async cancel(id: string): Promise<VideoJob> {
    const job = await this.get(id);
    if (job.status === "completed" || job.status === "failed") return job;
    const index = this.queue.indexOf(id);
    if (index >= 0) {
      this.queue.splice(index, 1);
      await this.fail(job, "cancelled", "Cancelled before it started.");
      return job;
    }
    if (this.running?.id === id) {
      this.running.controller.abort();
      await this.running.done;
    }
    return job;
  }

  /** Cancels when needed and removes the job and its files. */
  async delete(id: string): Promise<{ id: string; object: "video.deleted"; deleted: true }> {
    await this.cancel(id);
    this.jobs.delete(id);
    await rm(this.dir(id), { recursive: true, force: true });
    return { id, object: "video.deleted", deleted: true };
  }

  /** Re-queues a failed job; windows already made (and unchanged) are kept, so only missing windows run. */
  async retry(id: string): Promise<VideoJob> {
    const job = await this.get(id);
    if (job.status !== "failed") throw new VideoJobError(409, "not_retryable", `Video ${id} is ${job.status}; only a failed video can be retried.`);
    job.status = "queued";
    job.error = null;
    job.completed_at = null;
    job.orvlet.attempt += 1;
    for (const window of job.orvlet.windows) {
      if (window.status === "done") continue;
      window.status = "pending";
      delete window.error;
    }
    await this.save(job);
    this.enqueue(id);
    return job;
  }

  /** The server is stopping: the running job stops and is reported `interrupted`; queued jobs too at the next start. */
  async close(): Promise<void> {
    this.closing = true;
    this.queue.length = 0;
    const running = this.running;
    running?.controller.abort();
    await running?.done;
  }

  private enqueue(id: string): void {
    if (this.closing) return;
    this.queue.push(id);
    if (!this.running) void this.pump();
  }

  private async pump(): Promise<void> {
    for (let id = this.queue.shift(); id; id = this.queue.shift()) {
      const job = this.jobs.get(id);
      if (!job || job.status !== "queued") continue;
      const controller = new AbortController();
      const done = this.run(job, controller.signal).catch(async (error: unknown) => {
        if (this.closing) return this.fail(job, "interrupted", "The server stopped while this video was being made; finished windows were kept. Retry to continue.");
        const cancelled = controller.signal.aborted || (error instanceof ToolRunError && error.code === "cancelled");
        const code = cancelled ? "cancelled" : error instanceof VideoJobError || error instanceof ToolRunError ? error.code : "generation_failed";
        return this.fail(job, code, cancelled ? "Cancelled; finished windows were kept. Retry to continue." : error instanceof Error ? error.message : String(error));
      });
      this.running = { id, controller, done };
      try {
        await done;
      } finally {
        this.running = null;
      }
    }
  }

  private async fail(job: VideoJob, code: string, message: string): Promise<void> {
    job.status = "failed";
    job.error = { code, message };
    job.completed_at = nowSeconds();
    job.orvlet.estimatedSecondsRemaining = null;
    for (const window of job.orvlet.windows) if (window.status === "running") window.status = "failed";
    if (this.jobs.has(job.id)) await this.save(job).catch(() => undefined);
    this.options.log?.(`video ${job.id} failed: ${code}`);
  }

  private async run(job: VideoJob, signal: AbortSignal): Promise<void> {
    const route = (await this.routes()).routes.find((candidate) => candidate.id === job.model);
    if (!route) throw new VideoJobError(400, "model_not_found", `The local video model ${job.model} is no longer declared.`);
    const dir = this.dir(job.id);
    const windowsDir = join(dir, "windows");
    const reference = (await readdir(dir)).find((name) => name.startsWith("reference."));
    job.status = "in_progress";
    job.orvlet.startedAt = nowSeconds();
    await this.save(job);
    const started = Date.now();
    const total = job.orvlet.windows.length;
    const progressOf = (done: number, fraction: number) => Math.min(99, Math.floor((100 * (done + fraction)) / (total + 0.05)));
    let remade = false;
    const made = { count: 0 };
    for (const window of job.orvlet.windows) {
      const file = join(windowsDir, `w${window.index}.mp4`);
      // A kept window is reused only while its file is unchanged and nothing before it was made again
      // (each window is conditioned on the one before it).
      const kept = !remade && window.status === "done" && window.sha256 && (await stat(file).catch(() => null))?.isFile() && (await sha256File(file)) === window.sha256;
      if (kept) continue;
      remade = true;
      window.status = "pending";
      if (signal.aborted) throw new ToolRunError("cancelled", "Cancelled.");
      await this.runWindow(job, route, window, { file, windowsDir, reference: reference ? join(dir, reference) : undefined, signal, started, progressOf, made });
    }
    const out = join(dir, "video.mp4");
    const composed = await composeWindows({
      ffmpeg: this.options.ffmpeg ?? "ffmpeg",
      ffprobe: this.options.ffprobe ?? "ffprobe",
      plan: planFromJob(job),
      windowFiles: job.orvlet.windows.map((window) => join(windowsDir, `w${window.index}.mp4`)),
      fps: job.orvlet.fps,
      outPath: out,
      signal,
    });
    job.orvlet.output = { sha256: await sha256File(out), bytes: (await stat(out)).size, frames: composed.frames, blendedFrames: composed.blendedFrames };
    job.status = "completed";
    job.progress = 100;
    job.completed_at = nowSeconds();
    job.orvlet.estimatedSecondsRemaining = 0;
    await this.save(job);
  }

  private async runWindow(
    job: VideoJob,
    route: CommandRouteConfig,
    window: WindowRecord,
    context: {
      file: string;
      windowsDir: string;
      reference: string | undefined;
      signal: AbortSignal;
      started: number;
      progressOf: (done: number, fraction: number) => number;
      /** Windows made so far in this run (kept windows excluded), for the time estimate. */
      made: { count: number };
    },
  ): Promise<void> {
    // Admission before every window against memory measured now; it is not queued behind other programs.
    const { admission } = await this.admission(route);
    job.orvlet.memory = admission;
    if (admission.requiredBytes !== null && admission.availableBytes !== null && admission.requiredBytes > admission.availableBytes) {
      throw new VideoJobError(
        507,
        "insufficient_memory",
        `Window ${window.index + 1} needs about ${gib(admission.requiredBytes)} GiB but ${gib(admission.availableBytes)} GiB is available now; close other programs and retry.`,
      );
    }
    const done = job.orvlet.windows.filter((candidate) => candidate.status === "done").length;
    const remaining = job.orvlet.windows.length - done;
    window.status = "running";
    window.attempts += 1;
    delete window.error;
    await this.save(job);
    const partial = join(context.windowsDir, `w${window.index}.partial.mp4`);
    await rm(partial, { force: true });
    const windowStarted = Date.now();
    const [width, height] = job.size.split("x").map(Number) as [number, number];
    const previous = window.index > 0 ? join(context.windowsDir, `w${window.index - 1}.mp4`) : undefined;
    try {
      const stats = await runVideoTool({
        route,
        env: this.options.env,
        cwd: context.windowsDir,
        signal: context.signal,
        request: {
          prompt: job.prompt,
          durationSeconds: window.frames / job.orvlet.fps,
          width,
          height,
          fps: job.orvlet.fps,
          seed: window.seed,
          referenceImages: window.index === 0 && context.reference ? [context.reference] : [],
          outPath: partial,
          ...(route.window || job.orvlet.keyframes ? { frames: window.frames } : {}),
          ...(job.orvlet.keyframes ? { keyframes: job.orvlet.keyframes.map((frame) => ({ path: join(this.dir(job.id), frame.file), frameIndex: frame.frameIndex, strength: frame.strength, mode: frame.mode })) } : {}),
          ...(previous ? { conditionVideo: previous, conditionFrames: window.conditionFrames } : {}),
        },
        onProgress: (step, steps) => {
          if (steps <= 0) return;
          const fraction = Math.min(1, step / steps);
          job.progress = context.progressOf(done, fraction);
          // Time per window made so far in this run, times the windows still to make.
          const madeNow = context.made.count + fraction;
          const elapsed = (Date.now() - context.started) / 1000;
          job.orvlet.estimatedSecondsRemaining = Math.max(0, Math.round((elapsed / Math.max(madeNow, 1e-3)) * (remaining - fraction)));
        },
      });
      await rename(partial, context.file);
      window.status = "done";
      window.sha256 = await sha256File(context.file);
      window.seconds = Number(((Date.now() - windowStarted) / 1000).toFixed(1));
      if (stats.peakRssBytes !== undefined) window.peakRssBytes = stats.peakRssBytes;
      if (stats.peakMetalDriverBytes !== undefined) window.peakMetalDriverBytes = stats.peakMetalDriverBytes;
      job.progress = context.progressOf(done + 1, 0);
      context.made.count += 1;
      await recordMeasuredMemory(this.options.root, route.id, stats.peakRssBytes, stats.peakMetalDriverBytes);
      await this.save(job);
    } catch (error) {
      await rm(partial, { force: true });
      window.status = "failed";
      window.error = error instanceof Error ? error.message : String(error);
      throw error;
    }
  }
}
