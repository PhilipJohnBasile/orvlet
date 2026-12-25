import { randomUUID } from "node:crypto";
import { access, constants, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import {
  admitTemporalAdapterPlan,
  judgeTemporalCheckpointQualification,
  judgeTemporalQualification,
  temporalCheckpointQualificationReportSchema,
  temporalClipAlignmentRecordSchema,
  type TemporalCheckpointQualificationRecord,
  type TemporalRouteDefinition,
  temporalAdapterPlanSchema,
  temporalClipManifestSchema,
  TEMPORAL_MANIFEST_MAX_BYTES,
  type TemporalClipManifest,
  temporalQualificationReportSchema,
  type TemporalAdapterRequestPlan,
  type TemporalAdmission,
  type TemporalIssue,
  type TemporalQualificationRecord,
} from "@orvlet/shared/train-and-export";
import { hashRegularFile, readRegularFile } from "./trainingEvidenceFiles.js";
import { trainingChildEnvironment, type StartTrainingProcess } from "./trainingProcess.js";

/**
 * Main's owner of temporal adapter admission and qualification (specs/train-temporal-adapters-v153-row-1560.md).
 * It re-hashes every clip, runs the MLX worker in a bounded process group, validates the worker's report
 * with a strict schema, judges it with the shared rules and repeats the reload in a separate process.
 */
export interface TemporalAdapterQualificationOptions {
  readonly trainingRoot: string;
  readonly script: string;
  /** The add-on interpreter; called only when a qualification starts. */
  python(): Promise<string>;
  readonly env: NodeJS.ProcessEnv;
  readonly startProcess: StartTrainingProcess;
  readonly now: () => number;
  readonly platform: () => { os: "darwin" | "linux" | "win32"; arch: "arm64" | "x64"; memoryBytes: number; freeDiskBytes: () => Promise<number> };
  /** Wall-clock bound for one worker process. */
  readonly timeoutMs?: number;
  /** The exact-checkpoint PyTorch route. Without it that route cannot start. */
  readonly checkpointRoute?: {
    readonly script: string;
    /** The interpreter with PyTorch, Diffusers and PEFT and the directory holding the user's checkpoint copy. */
    environment(route: TemporalRouteDefinition): Promise<{ python: string; modelDirectory: string } | undefined>;
    /** Directories searched for ffmpeg and ffprobe; the decoders are user-installed tools, never bundled or downloaded. */
    readonly toolDirectories?: readonly string[];
    readonly timeoutMs?: number;
  };
}

export const TEMPORAL_WORKER_TIMEOUT_MS = 10 * 60_000;
export const TEMPORAL_CHECKPOINT_WORKER_TIMEOUT_MS = 60 * 60_000;
const DEFAULT_TOOL_DIRECTORIES = ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"] as const;

async function executableIn(directories: readonly string[], name: string): Promise<string | undefined> {
  for (const directory of directories) {
    const path = join(directory, name);
    try {
      await access(path, constants.X_OK);
      if ((await stat(path)).isFile()) return path;
    } catch {
      // Try the next directory.
    }
  }
  return undefined;
}

/** `<trainingRoot>/temporal-video.json`: `{ "python": "/abs/python", "modelDirectory": "/abs/LTX-Video-0.9.1" }`. */
export async function readTemporalVideoConfig(trainingRoot: string): Promise<{ python?: string; modelDirectory?: string }> {
  try {
    const value = JSON.parse(await readFile(join(trainingRoot, "temporal-video.json"), "utf8")) as { python?: unknown; modelDirectory?: unknown };
    return {
      ...(typeof value.python === "string" && isAbsolute(value.python) ? { python: value.python } : {}),
      ...(typeof value.modelDirectory === "string" && isAbsolute(value.modelDirectory) ? { modelDirectory: value.modelDirectory } : {}),
    };
  } catch {
    return {};
  }
}

export class TemporalAdapterQualificationV153Row1560 {
  constructor(private readonly options: TemporalAdapterQualificationOptions) {}

  async loadManifest(path: string): Promise<TemporalClipManifest> {
    const bytes = await readRegularFile(path);
    if (bytes.byteLength > TEMPORAL_MANIFEST_MAX_BYTES) throw new Error("The clip manifest is larger than 8 MiB.");
    let parsed: unknown;
    try {
      parsed = JSON.parse(bytes.toString("utf8"));
    } catch {
      throw new Error("The clip manifest is not valid JSON.");
    }
    const manifest = temporalClipManifestSchema.safeParse(parsed);
    if (!manifest.success) {
      const issue = manifest.error.issues[0];
      throw new Error(`The clip manifest is not valid: ${issue?.path.join(".") ?? ""} ${issue?.message ?? ""}`.trim());
    }
    return manifest.data;
  }

  async review(request: TemporalAdapterRequestPlan): Promise<TemporalAdmission> {
    const platform = this.options.platform();
    const clips = [];
    const verification: TemporalIssue[] = [];
    for (const { path, ...clip } of request.clips) {
      try {
        const actual = await hashRegularFile(path);
        if (actual !== clip.sha256) {
          verification.push({ code: "clip-hash-mismatch", clipId: clip.id, message: `Clip ${clip.id} has SHA-256 ${actual.slice(0, 12)}, not the declared ${clip.sha256.slice(0, 12)}.` });
        }
      } catch (error) {
        verification.push({ code: "clip-unreadable", clipId: clip.id, message: `Clip ${clip.id} cannot be read: ${error instanceof Error ? error.message : String(error)}` });
      }
      clips.push(clip);
    }
    const plan = temporalAdapterPlanSchema.parse({
      route: request.route,
      target: request.target,
      platform: {
        os: platform.os,
        arch: platform.arch,
        memoryBytes: platform.memoryBytes,
        freeDiskBytes: await platform.freeDiskBytes(),
      },
      clips,
      encoders: request.encoders,
      hyperparameters: request.hyperparameters,
    });
    const admission = admitTemporalAdapterPlan(plan);
    if (verification.length === 0) return admission;
    return { ...admission, admitted: false, issues: [...admission.issues, ...verification] };
  }

  async qualify(
    request: TemporalAdapterRequestPlan,
    signal: AbortSignal,
  ): Promise<{ admission: TemporalAdmission; record?: TemporalQualificationRecord | TemporalCheckpointQualificationRecord }> {
    const admission = await this.review(request);
    if (!admission.admitted || !admission.route) return { admission };
    if (admission.route.status !== "qualified" || request.target !== "local") {
      throw new Error(`${admission.route.label} is not a locally qualified route; Orvlet will not train it.`);
    }
    if (admission.route.worker === "ltx-torch-mps") return this.#qualifyCheckpointRoute(request, admission, admission.route, signal);
    const python = await this.options.python();
    const id = randomUUID();
    const directory = join(this.options.trainingRoot, "temporal", id);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const clips = request.clips.map((clip) => ({
      id: clip.id,
      path: clip.path,
      sha256: clip.sha256,
      split: clip.split,
      frames: clip.frames,
      fps: clip.fps,
      width: clip.width,
      height: clip.height,
      audio: clip.audio,
    }));
    const jobPath = join(directory, "job.json");
    const h = request.hyperparameters;
    await writeFile(
      jobPath,
      JSON.stringify({ protocol: 1, clips, outDir: directory, seed: request.seed, rank: h.rank, steps: h.steps, learningRate: h.learningRate, batchSize: h.batchSize }),
      { mode: 0o600 },
    );
    try {
      await this.#run(python, ["qualify", jobPath], directory, signal);
      const report = temporalQualificationReportSchema.parse(JSON.parse(await readFile(join(directory, "report.json"), "utf8")));
      const adapterSHA256 = await hashRegularFile(join(directory, "adapter.safetensors"));
      const baseSHA256 = await hashRegularFile(join(directory, "base.safetensors"));
      if (adapterSHA256 !== report.adapterSHA256 || baseSHA256 !== report.baseSHA256) {
        throw new Error("The adapter or base file on disk does not match the worker's report.");
      }
      const reloadJob = join(directory, "reload-job.json");
      await writeFile(
        reloadJob,
        JSON.stringify({
          protocol: 1,
          clips,
          basePath: join(directory, "base.safetensors"),
          adapterPath: join(directory, "adapter.safetensors"),
          adapterMeta: join(directory, "adapter.json"),
        }),
        { mode: 0o600 },
      );
      const lines = await this.#run(python, ["reload", reloadJob], directory, signal);
      const reloaded = lines.map((line) => JSON.parse(line) as { event?: string; adapterLoss?: number }).find((value) => value.event === "reloaded");
      if (typeof reloaded?.adapterLoss !== "number") throw new Error("The independent reload did not report a loss.");
      const matchesReport = Math.abs(reloaded.adapterLoss - report.heldout.adapterLoss) <= 1e-6;
      const verdict = judgeTemporalQualification(report);
      const failures = matchesReport ? verdict.failures : [...verdict.failures, "The independent reload process disagrees with the training process."];
      const record: TemporalQualificationRecord = {
        format: "orvlet.temporal-adapter-qualification-record",
        version: 1,
        id,
        createdAt: this.options.now(),
        route: request.route,
        verdict: { qualified: failures.length === 0, failures },
        report,
        independentReload: { adapterLoss: reloaded.adapterLoss, matchesReport },
        directory,
      };
      await writeFile(join(directory, "qualification.json"), JSON.stringify(record, null, 2), { mode: 0o600 });
      return { admission, record };
    } catch (error) {
      await rm(directory, { recursive: true, force: true });
      throw error;
    }
  }

  async #qualifyCheckpointRoute(
    request: TemporalAdapterRequestPlan,
    admission: TemporalAdmission,
    route: TemporalRouteDefinition,
    signal: AbortSignal,
  ): Promise<{ admission: TemporalAdmission; record?: TemporalCheckpointQualificationRecord }> {
    const options = this.options.checkpointRoute;
    const pin = route.checkpoint;
    if (!options || !pin) throw new Error(`${route.label} is not available in this build.`);
    const refuse = (code: TemporalIssue["code"], message: string): { admission: TemporalAdmission } => ({
      admission: { ...admission, admitted: false, issues: [...admission.issues, { code, message }] },
    });
    const environment = await options.environment(route);
    if (!environment?.python) {
      return refuse(
        "interpreter-missing",
        "Choose a Python with PyTorch, Diffusers and PEFT for this route by saving { \"python\": \"/absolute/path\" } in temporal-video.json under the training folder. Orvlet installs none of them.",
      );
    }
    try {
      await access(environment.python, constants.X_OK);
    } catch {
      return refuse("interpreter-missing", `${environment.python} is not an executable file.`);
    }
    try {
      if (!(await stat(environment.modelDirectory)).isDirectory()) throw new Error("not a directory");
    } catch {
      return refuse(
        "checkpoint-missing",
        `The ${route.checkpointId} copy was not found at ${environment.modelDirectory}. Orvlet does not download weights: place Hugging Face revision ${pin.revision} (${(pin.totalBytes / 2 ** 30).toFixed(1)} GiB) there.`,
      );
    }
    const directories = options.toolDirectories ?? DEFAULT_TOOL_DIRECTORIES;
    const ffmpeg = await executableIn(directories, "ffmpeg");
    const ffprobe = await executableIn(directories, "ffprobe");
    if (!ffmpeg || !ffprobe) return refuse("decoder-missing", "ffmpeg and ffprobe are needed to decode mp4 clips and were not found. Install them yourself; Orvlet does not bundle or download them.");
    const id = randomUUID();
    const directory = join(this.options.trainingRoot, "temporal", id);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const clips = request.clips.map((clip) => ({
      id: clip.id,
      path: clip.path,
      sha256: clip.sha256,
      split: clip.split,
      frames: clip.frames,
      fps: clip.fps,
      width: clip.width,
      height: clip.height,
      audio: clip.audio,
      caption: clip.caption,
    }));
    const h = request.hyperparameters;
    const common = { protocol: 1, clips, modelDir: environment.modelDirectory, expectedFiles: pin.files };
    const extraEnv = { ORVLET_FFMPEG: ffmpeg, ORVLET_FFPROBE: ffprobe };
    const limit = options.timeoutMs ?? TEMPORAL_CHECKPOINT_WORKER_TIMEOUT_MS;
    try {
      const jobPath = join(directory, "job.json");
      await writeFile(jobPath, JSON.stringify({ ...common, outDir: directory, seed: request.seed, rank: h.rank, steps: h.steps, learningRate: h.learningRate, batchSize: h.batchSize }), { mode: 0o600 });
      await this.#run(environment.python, ["qualify", jobPath], directory, signal, { script: options.script, extraEnv, timeoutMs: limit });
      const report = temporalCheckpointQualificationReportSchema.parse(JSON.parse(await readFile(join(directory, "report.json"), "utf8")));
      const adapterSHA256 = await hashRegularFile(join(directory, "adapter.safetensors"));
      if (adapterSHA256 !== report.adapterSHA256) throw new Error("The adapter file on disk does not match the worker's report.");
      const reloadJob = join(directory, "reload-job.json");
      await writeFile(
        reloadJob,
        JSON.stringify({ ...common, adapterPath: join(directory, "adapter.safetensors"), adapterMeta: join(directory, "adapter.json"), adapterSHA256 }),
        { mode: 0o600 },
      );
      const lines = await this.#run(environment.python, ["reload", reloadJob], directory, signal, { script: options.script, extraEnv, timeoutMs: limit });
      const reloaded = lines
        .map((line) => {
          try {
            return JSON.parse(line) as { event?: string; adapterLoss?: number; perFrameAdapter?: number[]; alignment?: unknown };
          } catch {
            return {};
          }
        })
        .find((value) => value.event === "reloaded");
      if (typeof reloaded?.adapterLoss !== "number" || !Array.isArray(reloaded.perFrameAdapter)) throw new Error("The independent reload did not report a loss.");
      const reloadAlignment = temporalClipAlignmentRecordSchema.array().parse(reloaded.alignment);
      const verdict = judgeTemporalCheckpointQualification(report, { transformerSha256: pin.transformerSha256 }, { adapterLoss: reloaded.adapterLoss, perFrameAdapter: reloaded.perFrameAdapter, alignment: reloadAlignment });
      const record: TemporalCheckpointQualificationRecord = {
        format: "orvlet.temporal-checkpoint-adapter-qualification-record",
        version: 1,
        id,
        createdAt: this.options.now(),
        route: request.route,
        checkpoint: { revision: pin.revision, transformerSha256: pin.transformerSha256, directory: environment.modelDirectory },
        verdict,
        report,
        independentReload: { adapterLoss: reloaded.adapterLoss, matchesReport: Math.abs(reloaded.adapterLoss - report.heldout.adapterLoss) <= 1e-5 * Math.abs(report.heldout.adapterLoss) },
        directory,
      };
      await writeFile(join(directory, "qualification.json"), JSON.stringify(record, null, 2), { mode: 0o600 });
      return { admission, record };
    } catch (error) {
      await rm(directory, { recursive: true, force: true });
      throw error;
    }
  }

  async #run(
    python: string,
    args: readonly string[],
    directory: string,
    signal: AbortSignal,
    override?: { script: string; extraEnv: Record<string, string>; timeoutMs: number },
  ): Promise<string[]> {
    const lines: string[] = [];
    const failures: string[] = [];
    const child = this.options.startProcess({
      command: python,
      args: ["-I", override?.script ?? this.options.script, ...args],
      cwd: directory,
      env: trainingChildEnvironment(this.options.env, override?.extraEnv),
      logFile: join(directory, "worker.log"),
      onLine: (line) => {
        lines.push(line);
        try {
          const event = JSON.parse(line) as { event?: string; message?: string };
          if (event.event === "failed" && event.message) failures.push(event.message);
        } catch {
          // Not a protocol line.
        }
      },
    });
    const stop = () => void child.stop({ graceMs: 1_000, killMs: 1_000 });
    if (signal.aborted) stop();
    signal.addEventListener("abort", stop, { once: true });
    const timer = setTimeout(stop, override?.timeoutMs ?? this.options.timeoutMs ?? TEMPORAL_WORKER_TIMEOUT_MS);
    timer.unref?.();
    try {
      const exit = await child.exited;
      if (exit.spawnError) throw new Error(`The worker could not start: ${exit.spawnError}`);
      if (signal.aborted) throw new Error("The qualification was cancelled.");
      if (exit.code !== 0) {
        if (failures[0]) throw new Error(failures[0]);
        // No protocol failure line: name the worker's last stderr line so the cause is visible.
        const log = await readFile(join(directory, "worker.log"), "utf8").catch(() => "");
        const last = log.trim().split("\n").filter((line) => line.trim()).at(-1)?.trim().slice(0, 400);
        throw new Error(`The temporal adapter worker exited with ${exit.code ?? exit.signal}.${last ? ` Last worker output: ${last}` : ""}`);
      }
      return lines;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", stop);
    }
  }
}
