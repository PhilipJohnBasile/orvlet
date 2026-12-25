// Separation and restoration jobs (specs/audio-editing-and-separation.md): convert, run the local
// helper, derive the exact residual, verify and promote.
import { access, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  compareAlignment,
  encodeWav,
  frameCount,
  levelReport,
  parseWav,
  remapChannels,
  resampleAudio,
  seamReport,
  subtractAudio,
  type PcmAudio,
} from "@orvlet/shared/audio-edit";
import { AUDIO_HELPER_SOURCE } from "./helper-source.js";
import { AUDIO_ROUTES, routeFor, runHelper, type HelperEvent } from "./routes.js";
import {
  AudioCommandError,
  appendHistory,
  findSource,
  loadProject,
  nowIso,
  readSourceVerified,
  saveProject,
  sha256Bytes,
  writeFileAtomic,
  type AudioSource,
} from "./store.js";

export interface ModelJobInput {
  dir: string;
  sourceId: string;
  kind: "separate" | "restore";
  routeId: string;
  stem?: string;
  query?: string;
  python: string | undefined;
  modelDir: string | undefined;
  signal: AbortSignal;
  log: (line: string) => void;
}

export interface ModelJobResult {
  jobId: string;
  state: "completed" | "cancelled";
  outputs: AudioSource[];
  report: Record<string, unknown>;
}

function toInterleaved(channels: Float32Array[]): Buffer {
  const frames = channels[0]?.length ?? 0;
  const out = new Float32Array(frames * channels.length);
  for (let i = 0; i < frames; i += 1) channels.forEach((channel, c) => (out[i * channels.length + c] = channel[i] as number));
  return Buffer.from(out.buffer, out.byteOffset, out.byteLength);
}

function fromInterleaved(bytes: Buffer, channelCount: number): Float32Array[] {
  const view = new Float32Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
  const frames = Math.floor(view.length / channelCount);
  const channels = Array.from({ length: channelCount }, () => new Float32Array(frames));
  for (let i = 0; i < frames; i += 1) for (let c = 0; c < channelCount; c += 1) (channels[c] as Float32Array)[i] = view[i * channelCount + c] as number;
  return channels;
}

function fitLength(channels: Float32Array[], frames: number): { channels: Float32Array[]; adjustedFrames: number } {
  const actual = channels[0]?.length ?? 0;
  if (actual === frames) return { channels, adjustedFrames: 0 };
  return {
    channels: channels.map((channel) => {
      const out = new Float32Array(frames);
      out.set(channel.subarray(0, Math.min(frames, channel.length)));
      return out;
    }),
    adjustedFrames: frames - actual,
  };
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

export async function runModelJob(input: ModelJobInput): Promise<ModelJobResult> {
  const task = input.kind === "separate" ? "separate" : "denoise";
  const route = routeFor(input.routeId, task);
  const query = input.query?.trim();
  let stem: string;
  if (route.textGuided) {
    if (input.stem !== undefined) throw new AudioCommandError(`Route ${route.id} is text-guided: describe the target with --query "TEXT" instead of --stem.`, 2);
    if (!query) throw new AudioCommandError(`Route ${route.id} needs --query "TEXT" naming the sound to separate.`, 2);
    if ([...query].length > 200 || /\p{Cc}/u.test(query)) throw new AudioCommandError("--query takes one line of at most 200 characters.", 2);
    stem = "query";
  } else {
    if (input.query !== undefined) {
      const textRoutes = AUDIO_ROUTES.filter((candidate) => candidate.textGuided).map((candidate) => candidate.id);
      throw new AudioCommandError(
        `unsupported-text-query: route ${route.id} separates named stems only. Text-guided routes: ${textRoutes.join(", ") || "none"}.`,
        2,
      );
    }
    stem = input.stem ?? route.stems[0] ?? "";
    if (!route.stems.includes(stem)) {
      const others = AUDIO_ROUTES.filter((candidate) => candidate.task === task && candidate.stems.includes(stem)).map((candidate) => candidate.id);
      throw new AudioCommandError(
        `Unsupported stem "${stem}" for route ${route.id}. Supported: ${route.stems.join(", ")}.${others.length > 0 ? ` Routes with ${stem}: ${others.join(", ")}.` : ""}`,
        2,
      );
    }
  }
  const python = input.python ?? process.env.ORVLET_AUDIO_PYTHON;
  if (!python) throw new AudioCommandError(`Set --python or ORVLET_AUDIO_PYTHON to a Python with ${route.needs} installed.`, 2);
  if (!input.modelDir) throw new AudioCommandError("--model-dir (a local model directory) is required; nothing is downloaded.", 2);
  const weights = join(input.modelDir, route.modelFiles[0] as string);
  for (const name of route.modelFiles) {
    if (!(await exists(join(input.modelDir, name)))) {
      throw new AudioCommandError(`The model directory for ${route.id} needs ${route.modelFiles.join(" and ")}: ${input.modelDir}`);
    }
  }

  const project = await loadProject(input.dir);
  const source = findSource(project, input.sourceId);
  const original = parseWav(await readSourceVerified(input.dir, source));
  const frames = frameCount(original);
  if (frames < 1024) throw new AudioCommandError("The source is too short to process (under 1024 samples).");

  project.counters.job += 1;
  const jobId = `j${project.counters.job}`;
  await saveProject(input.dir, project);
  const jobDir = join(input.dir, "jobs", jobId);
  await mkdir(jobDir, { recursive: true });
  const helperPath = join(jobDir, "helper.py");
  await writeFile(helperPath, AUDIO_HELPER_SOURCE);
  const modelInput: PcmAudio = {
    sampleRate: route.modelRate,
    channels: remapChannels(resampleAudio(original, route.modelRate).channels, route.modelChannels),
  };
  const inputPath = join(jobDir, "input.f32");
  const outputPath = join(jobDir, "output.f32");
  await writeFile(inputPath, toInterleaved(modelInput.channels));

  const chunks: { index: number; start: number; end: number }[] = [];
  let plan: HelperEvent | undefined;
  let weightsSha256: string | undefined;
  const startedAt = Date.now();
  const fail = async (message: string, state: "failed" | "cancelled"): Promise<never> => {
    const finished = await loadProject(input.dir);
    finished.jobs.push({ id: jobId, kind: input.kind, state, source: source.id, route: route.id, finishedAt: nowIso(), outputs: [] });
    await saveProject(input.dir, finished);
    await writeFile(join(jobDir, "job.json"), `${JSON.stringify({ id: jobId, state, message, chunks, plan }, null, 2)}\n`);
    await appendHistory(input.dir, { action: state === "cancelled" ? "job-cancelled" : "job-failed", source: source.id, detail: { jobId, route: route.id, message, chunksFinished: chunks.length } });
    throw new AudioCommandError(message);
  };

  let run;
  try {
    run = await runHelper({
      python,
      args: [
        helperPath, "--task", route.helperTask, "--model-dir", input.modelDir, "--weights", weights, "--input", inputPath,
        "--output", outputPath, "--channels", String(route.modelChannels),
        ...(route.textGuided ? ["--query", query as string] : ["--stem", stem]),
      ],
      signal: input.signal,
      onEvent: (event) => {
        if (event.event === "start") weightsSha256 = String(event.weightsSha256 ?? "");
        if (event.event === "plan") {
          plan = event;
          input.log(`plan: ${String(event.chunks)} chunk(s) of ${String(event.chunkSamples)} samples, step ${String(event.stepSamples)}`);
        }
        if (event.event === "chunk") {
          chunks.push({ index: Number(event.index), start: Number(event.start), end: Number(event.end) });
          input.log(`chunk ${Number(event.index) + 1}/${String(plan?.chunks ?? "?")} [${String(event.start)}, ${String(event.end)})`);
        }
      },
    });
  } catch (error) {
    return await fail(error instanceof Error ? error.message : String(error), "failed");
  }
  if (run.cancelled) {
    await rm(inputPath, { force: true });
    await rm(outputPath, { force: true });
    return await fail(`Cancelled after ${chunks.length} chunk(s); no output was kept and the source is unchanged.`, "cancelled");
  }

  const raw = await readFile(outputPath).catch(() => Buffer.alloc(0));
  const expectedBytes = (modelInput.channels[0]?.length ?? 0) * route.modelChannels * 4;
  if (raw.length !== expectedBytes) {
    return await fail(`The helper returned ${raw.length} bytes; expected ${expectedBytes}.`, "failed");
  }
  const modelOut: PcmAudio = { sampleRate: route.modelRate, channels: fromInterleaved(raw, route.modelChannels) };
  const back = resampleAudio(modelOut, original.sampleRate);
  const fitted = fitLength(remapChannels(back.channels, original.channels.length), frames);
  const target: PcmAudio = { sampleRate: original.sampleRate, channels: fitted.channels };
  const residual = subtractAudio(original, target);
  const reconstruction = compareAlignment(original, {
    sampleRate: original.sampleRate,
    channels: target.channels.map((channel, c) => channel.map((v, i) => v + ((residual.channels[c] as Float32Array)[i] as number))),
  });
  const modelSeams = chunks.slice(1).map((chunk) => Math.round((chunk.start * original.sampleRate) / route.modelRate));
  const seams = seamReport(target, modelSeams);
  const levels = { source: levelReport(original), target: levelReport(target), residual: levelReport(residual) };

  const stamp = nowIso();
  const fresh = await loadProject(input.dir);
  const outputs: AudioSource[] = [];
  const makeSource = async (audio: PcmAudio, kind: AudioSource["origin"]["kind"], label: string): Promise<void> => {
    fresh.counters.source += 1;
    const id = `s${fresh.counters.source}`;
    const bytes = encodeWav(audio, "32f");
    const file = `sources/${id}.wav`;
    await mkdir(join(input.dir, "sources"), { recursive: true });
    await writeFileAtomic(join(input.dir, file), bytes);
    const record: AudioSource = {
      id,
      label,
      file,
      sha256: sha256Bytes(bytes),
      sampleRate: audio.sampleRate,
      channels: audio.channels.length,
      frames: frameCount(audio),
      durationSeconds: frameCount(audio) / audio.sampleRate,
      license: source.license,
      origin: { kind, parent: source.id, jobId, route: route.id, model: route.modelLabel, stem, ...(route.textGuided ? { query: query as string } : {}), synthetic: route.synthetic, limits: route.limits },
      addedAt: stamp,
    };
    fresh.sources.push(record);
    outputs.push(record);
  };
  const isRestore = input.kind === "restore";
  await makeSource(target, isRestore ? "restoration" : "separation-target", `${source.label} - ${isRestore ? "restored" : route.textGuided ? `"${query as string}"` : stem}`);
  await makeSource(residual, isRestore ? "restoration-residual" : "separation-residual", `${source.label} - ${isRestore ? "removed" : "residual"}`);
  fresh.jobs.push({ id: jobId, kind: input.kind, state: "completed", source: source.id, route: route.id, finishedAt: stamp, outputs: outputs.map((o) => o.id) });
  const report = {
    jobId,
    route: route.id,
    model: route.modelLabel,
    weightsSha256,
    helperSha256: sha256Bytes(Buffer.from(AUDIO_HELPER_SOURCE)),
    stem,
    ...(route.textGuided ? { query } : {}),
    synthetic: route.synthetic,
    limits: route.limits,
    sourceId: source.id,
    outputs: outputs.map((o) => ({ id: o.id, file: o.file, sha256: o.sha256, kind: o.origin.kind })),
    frames,
    sampleRate: original.sampleRate,
    lengthAdjustedFrames: fitted.adjustedFrames,
    chunks,
    plan,
    levels,
    reconstruction: { maxAbsError: reconstruction.maxAbsError, errorRmsDb: reconstruction.errorRmsDb, lagFrames: reconstruction.lagFrames },
    seams,
    elapsedMs: Date.now() - startedAt,
  };
  await writeFile(join(jobDir, "job.json"), `${JSON.stringify(report, null, 2)}\n`);
  await rm(inputPath, { force: true });
  await rm(outputPath, { force: true });
  await saveProject(input.dir, fresh);
  await appendHistory(input.dir, { action: isRestore ? "restore" : "separate", source: source.id, detail: { jobId, route: route.id, stem, outputs: outputs.map((o) => o.id) } });
  return { jobId, state: "completed", outputs, report };
}
