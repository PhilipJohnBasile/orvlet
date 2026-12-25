import { randomUUID } from "node:crypto";
import { access, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, extname, join, resolve } from "node:path";
import { z } from "zod";
import { buildLocalArguments, buildPlan, FinishingRefusal, type FinishingPlan } from "./plan.js";
import {
  ffprobePathFor,
  probeMedia,
  runProcess,
  sha256File,
} from "./process.js";
import {
  FinishingManifestSchema,
  FinishingOperationSchema,
  FinishingRouteSchema,
  GENERATED_DETAIL_STATEMENT,
  HistoryFileSchema,
  type FileFact,
  type FinishingManifest,
  type FinishingOperationInput,
  type FinishingRouteInput,
  type HistoryEntry,
  type MediaProbe,
  type ValidationCheck,
} from "./types.js";

export const HISTORY_FILE = "finishing-history.json";

export interface RunFinishingJobOptions {
  sourcePath: string;
  outputDir?: string;
  operations: readonly FinishingOperationInput[];
  route?: FinishingRouteInput;
  timeoutMs?: number;
  signal?: AbortSignal;
  now?: () => Date;
  /** FFmpeg and FFprobe for probing and measuring when the route is not the local one (default: PATH). */
  probeTools?: { ffmpeg: string; ffprobe: string };
}

export type FinishingJobResult =
  | { ok: true; manifestPath: string; outputPath: string; manifest: FinishingManifest }
  | { ok: false; stage: "refused" | "probe" | "run" | "validation" | "source-changed" | "canceled"; message: string; checks?: ValidationCheck[] };

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function fileFact(path: string, ffprobe: string, probe?: MediaProbe): Promise<FileFact> {
  const [info, sha256, p] = await Promise.all([
    stat(path),
    sha256File(path),
    probe ? Promise.resolve(probe) : probeMedia(path, ffprobe),
  ]);
  return { path, sha256, size: info.size, probe: p };
}

async function readHistory(dir: string): Promise<HistoryEntry[]> {
  try {
    const parsed = HistoryFileSchema.safeParse(JSON.parse(await readFile(join(dir, HISTORY_FILE), "utf8")));
    return parsed.success ? parsed.data.entries : [];
  } catch {
    return [];
  }
}

export async function listFinishingHistory(dir: string): Promise<HistoryEntry[]> {
  return readHistory(resolve(dir));
}

async function ssimToSource(
  ffmpeg: string,
  outputPath: string,
  sourcePath: string,
  source: MediaProbe,
  timeoutMs: number,
): Promise<number | null> {
  const v = source.video;
  if (!v) return null;
  const fpsStage = source.kind === "video" && v.fps ? `,fps=${v.fps}` : "";
  const filter = `[0:v]scale=${v.width}:${v.height}:flags=bicubic${fpsStage}[a];[a][1:v]ssim`;
  const args = ["-hide_banner", "-nostdin", "-i", outputPath, "-i", sourcePath];
  if (source.kind === "video") args.push("-t", "5");
  args.push("-lavfi", filter, "-f", "null", "-");
  const r = await runProcess(ffmpeg, args, { timeoutMs });
  const m = /All:([0-9.]+)/.exec(r.stderr);
  return m ? Number(m[1]) : null;
}

async function sceneCuts(
  ffmpeg: string,
  sourcePath: string,
  timeoutMs: number,
): Promise<number | null> {
  const r = await runProcess(
    ffmpeg,
    ["-hide_banner", "-nostdin", "-i", sourcePath, "-an", "-vf", "select='gt(scene,0.4)',showinfo", "-f", "null", "-"],
    { timeoutMs },
  );
  if (r.code !== 0) return null;
  return (r.stderr.match(/Parsed_showinfo[^\n]*\bn:\s*\d+/g) ?? []).length;
}

function durationOf(p: MediaProbe): number | null {
  return p.video?.durationSeconds ?? p.audio?.durationSeconds ?? p.durationSeconds;
}

function validate(
  plan: FinishingPlan,
  source: MediaProbe,
  output: MediaProbe,
  usesExternal: boolean,
): ValidationCheck[] {
  const checks: ValidationCheck[] = [];
  const add = (name: string, ok: boolean, detail: string) => checks.push({ name, ok, detail });
  add("kind", output.kind === plan.kind, `output is ${output.kind}, expected ${plan.kind}`);
  if (!usesExternal) {
    const expectedVideo = plan.kind === "image" ? "png" : "h264";
    if (plan.kind !== "audio") {
      add("video-codec", output.video?.codec === expectedVideo, `video codec ${output.video?.codec ?? "none"}, expected ${expectedVideo}`);
    }
    if (plan.kind === "video" && source.audio) {
      add("audio-codec", output.audio?.codec === "aac", `audio codec ${output.audio?.codec ?? "none"}, expected aac`);
    }
    if (plan.kind === "audio") {
      add("audio-codec", output.audio?.codec === "aac", `audio codec ${output.audio?.codec ?? "none"}, expected aac`);
    }
    if (plan.kind === "video") {
      add("container", /mp4/.test(output.container), `container ${output.container}, expected mp4`);
    }
  }
  if (plan.kind !== "audio" && plan.expectedWidth !== null && plan.expectedHeight !== null) {
    const w = output.video?.width;
    const h = output.video?.height;
    add(
      "dimensions",
      w === plan.expectedWidth && h === plan.expectedHeight,
      `output ${w}x${h}, expected ${plan.expectedWidth}x${plan.expectedHeight}`,
    );
  }
  if (plan.kind === "video") {
    const srcDur = source.video?.durationSeconds ?? source.durationSeconds;
    const outDur = output.video?.durationSeconds ?? output.durationSeconds;
    if (srcDur !== null && outDur !== null && srcDur !== undefined && outDur !== undefined) {
      const tol = Math.max(1 / (source.video?.fps ?? 25), 0.05);
      add("duration", Math.abs(srcDur - outDur) <= tol, `video ${outDur.toFixed(3)} s vs source ${srcDur.toFixed(3)} s (tolerance ${tol.toFixed(3)} s)`);
    }
    if (plan.expectedFps !== null && output.video?.fps) {
      add("frame-rate", Math.abs(output.video.fps - plan.expectedFps) <= 0.05 * plan.expectedFps, `output ${output.video.fps.toFixed(2)} fps, expected ${plan.expectedFps}`);
    }
    if (plan.expectedFps !== null && output.video?.frames && srcDurOrNull(source) !== null && source.video?.fps && plan.expectedFps !== source.video.fps) {
      const expected = (srcDurOrNull(source) as number) * plan.expectedFps;
      add("frame-count", Math.abs(output.video.frames - expected) <= 0.02 * expected + 1, `output ${output.video.frames} frames, expected about ${Math.round(expected)}`);
    }
    if (source.audio && output.audio) {
      const a = output.audio.durationSeconds;
      const v = output.video?.durationSeconds;
      if (a !== null && v !== null && a !== undefined && v !== undefined) {
        add("audio-video-sync", Math.abs(a - v) <= 0.1, `audio ${a.toFixed(3)} s vs video ${v.toFixed(3)} s`);
      }
    }
  }
  if (plan.kind === "audio") {
    const s = durationOf(source);
    const o = durationOf(output);
    if (s !== null && o !== null) add("duration", Math.abs(s - o) <= 0.1, `audio ${o.toFixed(3)} s vs source ${s.toFixed(3)} s`);
  }
  return checks;
}

function srcDurOrNull(p: MediaProbe): number | null {
  return p.video?.durationSeconds ?? p.durationSeconds;
}

async function nextOutputPath(dir: string, stem: string, ext: string): Promise<string> {
  for (let i = 1; i < 10_000; i++) {
    const suffix = i === 1 ? "" : `-${i}`;
    const candidate = join(dir, `${stem}.finished${suffix}.${ext}`);
    if (!(await exists(candidate)) && !(await exists(candidate.replace(/\.[^.]+$/, ".json")))) {
      return candidate;
    }
  }
  throw new Error("Too many finished exports with this name.");
}

export async function runFinishingJob(options: RunFinishingJobOptions): Promise<FinishingJobResult> {
  const timeoutMs = options.timeoutMs ?? 600_000;
  const now = options.now ?? (() => new Date());
  const sourcePath = resolve(options.sourcePath);
  const outDir = resolve(options.outputDir ?? dirname(sourcePath));

  let operations;
  let route;
  try {
    operations = z.array(FinishingOperationSchema).parse(options.operations);
    route = FinishingRouteSchema.parse(options.route ?? { kind: "local" });
  } catch (e) {
    return { ok: false, stage: "refused", message: `Invalid job: ${e instanceof z.ZodError ? e.issues.map((i) => i.message).join("; ") : String(e)}` };
  }
  if (route.kind === "external") {
    const hasIn = route.args.some((a) => a.includes("{input}"));
    const hasOut = route.args.some((a) => a.includes("{output}"));
    if (!hasIn || !hasOut) {
      return { ok: false, stage: "refused", message: "External route arguments must contain {input} and {output}." };
    }
  }
  const learned = operations.filter((op) => op.kind === "learned-upscale");
  if (route.kind !== "model" && learned.length > 0) {
    return { ok: false, stage: "refused", message: "learned-upscale runs only through a model route (a learned model you installed)." };
  }
  let modelFacts: { id: string; weights: string; weightsSha256: string; license: string } | undefined;
  if (route.kind === "model") {
    if (!["{input}", "{output}", "{scale}"].every((token) => route.args.some((a) => a.includes(token)))) {
      return { ok: false, stage: "refused", message: "Model route arguments must contain {input}, {output} and {scale}." };
    }
    const only = operations[0];
    if (operations.length !== 1 || only?.kind !== "learned-upscale") {
      return { ok: false, stage: "refused", message: "A model route takes exactly one learned-upscale operation; chain jobs for more steps." };
    }
    if (!route.scales.includes(only.scale)) {
      return { ok: false, stage: "refused", message: `${route.label} supports scale ${route.scales.join(", ")}; ${only.scale} was asked for.` };
    }
    let weightsHash: string;
    try {
      weightsHash = await sha256File(route.model.weights);
    } catch {
      return { ok: false, stage: "refused", message: `The model weights ${route.model.weights} cannot be read.` };
    }
    if (weightsHash !== route.model.weightsSha256) {
      return { ok: false, stage: "refused", message: `The model weights ${route.model.weights} do not match the declared SHA-256; nothing was run.` };
    }
    modelFacts = route.model;
  }
  const ffmpeg = route.kind === "local" ? (route.ffmpegPath ?? "ffmpeg") : route.executable;
  const ffprobe = ffprobePathFor(route.kind === "local" ? ffmpeg : "ffmpeg");
  const probeTool = route.kind === "local" ? ffprobe : (options.probeTools?.ffprobe ?? "ffprobe");
  const measureFfmpeg = route.kind === "local" ? ffmpeg : (options.probeTools?.ffmpeg ?? "ffmpeg");

  let sourceFact: FileFact;
  try {
    if (!(await exists(sourcePath))) throw new Error(`Source not found: ${sourcePath}`);
    sourceFact = await fileFact(sourcePath, probeTool);
  } catch (e) {
    return { ok: false, stage: "probe", message: e instanceof Error ? e.message : String(e) };
  }

  let plan: FinishingPlan;
  try {
    plan = buildPlan(sourceFact.probe, operations);
  } catch (e) {
    if (e instanceof FinishingRefusal) return { ok: false, stage: "refused", message: e.message };
    throw e;
  }
  const ext = route.kind === "external" ? route.outputExtension : plan.outputExtension;
  const scale = String(learned[0]?.scale ?? "");

  await mkdir(outDir, { recursive: true });
  const stem = basename(sourcePath, extname(sourcePath));
  const finalPath = await nextOutputPath(outDir, stem, ext);
  const jobId = randomUUID();
  const tmpPath = join(outDir, `.${stem}.partial-${jobId}.${ext}`);

  let args: string[];
  let version: string;
  if (route.kind === "local") {
    args = buildLocalArguments(sourcePath, tmpPath, sourceFact.probe, plan);
    const v = await runProcess(ffmpeg, ["-version"], { timeoutMs: 15_000 });
    version = v.code === 0 ? (v.stdout.split("\n")[0] ?? "").trim() : "unknown";
  } else if (route.kind === "model") {
    args = route.args.map((a) => a.replaceAll("{input}", sourcePath).replaceAll("{output}", tmpPath).replaceAll("{scale}", scale));
    version = `${route.model.id} (weights sha256 ${route.model.weightsSha256.slice(0, 12)})`;
  } else {
    args = route.args.map((a) => a.replaceAll("{input}", sourcePath).replaceAll("{output}", tmpPath));
    const v = await runProcess(ffmpeg, route.versionArgs, { timeoutMs: 15_000 });
    version = v.code === 0 ? (v.stdout.split("\n")[0] ?? "").trim() || "unknown" : "unknown";
  }

  const run = await runProcess(ffmpeg, args, {
    timeoutMs: route.kind === "model" ? route.timeoutSeconds * 1_000 : timeoutMs,
    ...(options.signal ? { signal: options.signal } : {}),
    ...(route.kind === "model"
      ? {
          processGroup: true,
          // The tool finds the same FFmpeg Orvlet measures with.
          env: { ...process.env, PATH: [dirname(measureFfmpeg), process.env.PATH ?? ""].filter((part) => part && part !== ".").join(":") },
        }
      : {}),
  });
  if (options.signal?.aborted) {
    await rm(tmpPath, { force: true });
    return { ok: false, stage: "canceled", message: "The job was canceled; nothing was exported." };
  }
  if (run.code !== 0 || run.timedOut) {
    await rm(tmpPath, { force: true });
    const tail = run.stderr.trim().split("\n").slice(-3).join(" | ");
    return {
      ok: false,
      stage: "run",
      message: run.timedOut ? "The media tool timed out." : `The media tool failed (exit ${run.code}): ${tail}`,
    };
  }

  try {
    const after = await sha256File(sourcePath);
    if (after !== sourceFact.sha256) {
      await rm(tmpPath, { force: true });
      return { ok: false, stage: "source-changed", message: "The source changed while the job ran; nothing was exported." };
    }
    let outProbe: MediaProbe;
    try {
      outProbe = await probeMedia(tmpPath, probeTool);
    } catch (e) {
      await rm(tmpPath, { force: true });
      return { ok: false, stage: "validation", message: `Output is not readable media: ${e instanceof Error ? e.message : String(e)}` };
    }
    const checks = validate(plan, sourceFact.probe, outProbe, route.kind !== "local");
    const warnings: string[] = [];
    let ssim: number | null = null;
    let cuts: number | null = null;
    if (outProbe.video && sourceFact.probe.video) {
      ssim = await ssimToSource(measureFfmpeg, tmpPath, sourcePath, sourceFact.probe, timeoutMs);
      if (ssim !== null && ssim < 0.9) {
        warnings.push(`Output differs substantially from the source (SSIM ${ssim.toFixed(3)} after scaling back); review for introduced detail or loss.`);
      }
      if (ssim === null) warnings.push("Fidelity to the source could not be measured.");
    }
    if (operations.some((o) => o.kind === "frame-interpolate") && sourceFact.probe.kind === "video") {
      cuts = await sceneCuts(measureFfmpeg, sourcePath, timeoutMs);
      if (cuts && cuts > 0) {
        warnings.push(`Source has ${cuts} scene cut(s); interpolated frames across cuts are likely blended or warped (artifacts).`);
      }
    }
    const failed = checks.filter((c) => !c.ok);
    if (failed.length) {
      await rm(tmpPath, { force: true });
      return { ok: false, stage: "validation", message: `Export validation failed: ${failed.map((c) => c.name).join(", ")}.`, checks };
    }

    const outputFact = await fileFact(tmpPath, probeTool, outProbe);
    await rename(tmpPath, finalPath);
    outputFact.path = finalPath;

    const history = await readHistory(outDir);
    const parent = history.find((h) => h.outputSha256 === sourceFact.sha256) ?? null;
    const manifest: FinishingManifest = {
      schemaVersion: 1,
      jobId,
      parentJobId: parent?.jobId ?? null,
      createdAt: now().toISOString(),
      route: { kind: route.kind, executable: ffmpeg, version, ...(modelFacts ? { model: modelFacts } : {}) },
      operations,
      arguments: args.map((a) => (a === tmpPath ? finalPath : a)),
      source: sourceFact,
      output: outputFact,
      generatedDetail: plan.generatedDetail,
      generatedDetailStatement: plan.generatedDetail ? GENERATED_DETAIL_STATEMENT : null,
      validation: { ok: true, checks, ssimToSource: ssim, sourceSceneCuts: cuts, warnings },
    };
    const manifestPath = finalPath.replace(/\.[^.]+$/, ".json");
    await writeFile(manifestPath, JSON.stringify(manifest, null, 2) + "\n");
    const entry: HistoryEntry = {
      jobId,
      parentJobId: manifest.parentJobId,
      createdAt: manifest.createdAt,
      sourcePath,
      sourceSha256: sourceFact.sha256,
      outputPath: finalPath,
      outputSha256: outputFact.sha256,
      manifestPath,
      operations: operations.map((o) => o.kind),
    };
    const historyPath = join(outDir, HISTORY_FILE);
    const tmpHistory = `${historyPath}.${jobId}.tmp`;
    await writeFile(tmpHistory, JSON.stringify({ schemaVersion: 1, entries: [...history, entry] }, null, 2) + "\n");
    await rename(tmpHistory, historyPath);
    return { ok: true, manifestPath, outputPath: finalPath, manifest };
  } finally {
    await rm(tmpPath, { force: true });
  }
}

export type VerifyStatus = "intact" | "export-changed" | "source-changed" | "source-missing" | "export-missing" | "manifest-invalid";

export async function verifyFinishedExport(manifestPath: string, ffprobe = "ffprobe"): Promise<{
  status: VerifyStatus;
  detail: string;
  manifest?: FinishingManifest;
}> {
  let manifest: FinishingManifest;
  try {
    manifest = FinishingManifestSchema.parse(JSON.parse(await readFile(manifestPath, "utf8")));
  } catch (e) {
    return { status: "manifest-invalid", detail: e instanceof Error ? e.message : String(e) };
  }
  if (!(await exists(manifest.output.path))) return { status: "export-missing", detail: manifest.output.path, manifest };
  const outHash = await sha256File(manifest.output.path);
  if (outHash !== manifest.output.sha256) {
    return { status: "export-changed", detail: "The export no longer matches the recorded hash.", manifest };
  }
  if (!(await exists(manifest.source.path))) {
    return { status: "source-missing", detail: manifest.source.path, manifest };
  }
  if ((await sha256File(manifest.source.path)) !== manifest.source.sha256) {
    return { status: "source-changed", detail: "The source differs from the one this export was made from.", manifest };
  }
  try {
    const probe = await probeMedia(manifest.output.path, ffprobe);
    const same = probe.container === manifest.output.probe.container && probe.video?.width === manifest.output.probe.video?.width && probe.video?.codec === manifest.output.probe.video?.codec;
    if (!same) return { status: "export-changed", detail: "Probe differs from the recorded probe.", manifest };
  } catch (e) {
    return { status: "export-changed", detail: e instanceof Error ? e.message : String(e), manifest };
  }
  return { status: "intact", detail: "Export and source match the manifest.", manifest };
}
