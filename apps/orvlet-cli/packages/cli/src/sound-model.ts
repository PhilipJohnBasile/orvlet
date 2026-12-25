// Learned local sound-effect route `mlx.moss-soundeffect/1` (specs/sound-timeline.md "Learned local
// route"). The model runs in a separate Python process the user names; Orvlet never downloads
// weights and starts the helper with the Hugging Face offline flags. The helper source is embedded,
// written into the job directory and hashed into the job record.
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { access, constants, mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { delimiter, isAbsolute, join } from "node:path";
import { resampleAudio } from "@orvlet/shared/audio-edit";
import { measureLoudness } from "@orvlet/shared/sound-loudness";
import { SOUND_ID_PATTERN, type SoundAsset, type SoundJob, type SoundProject } from "@orvlet/shared/sound-project";
import { SOUND_MODEL_CODEC_ID, SOUND_MODEL_ID, SOUND_MODEL_ROUTE, SOUND_MODEL_TOKENS_PER_SECOND, SoundRouteError, admitModelRequest } from "@orvlet/shared/sound-routes";
import { decodeWavMono16, encodeWavMono16, measureLevels, quantize16 } from "@orvlet/shared/sound-wav";
import { AudioCommandError } from "./audio/store.js";
import { runHelper, type HelperEvent } from "./audio/routes.js";
import { SoundUsageError, numberOption, type SoundCommandContext, type SoundOptions } from "./sound-context.js";
import { SoundRefusal } from "./sound-refusal.js";
import { loadProject, nextId, projectPaths, saveProject, sha256Hex, writeAsset } from "./sound-store.js";

export const SOUND_MODEL_HELPER_SOURCE = String.raw`import argparse, json, sys, time

def emit(**fields):
    print(json.dumps(fields), flush=True)

parser = argparse.ArgumentParser()
parser.add_argument("--model-dir", required=True)
parser.add_argument("--codec-dir", required=True)
parser.add_argument("--prompt", required=True)
parser.add_argument("--tokens", type=int, required=True)
parser.add_argument("--max-tokens", type=int, required=True)
parser.add_argument("--seed", type=int, required=True)
parser.add_argument("--out", required=True)
args = parser.parse_args()

emit(event="loading", model_dir=args.model_dir)
import numpy as np
import mlx.core as mx
from mlx_audio.tts import load

mx.random.seed(args.seed)
started = time.time()
model = load(args.model_dir, lazy=True)
emit(event="loaded", seconds=round(time.time() - started, 2))
started = time.time()
result = next(model.generate(
    text="",
    ambient_sound=args.prompt,
    tokens=args.tokens,
    max_tokens=args.max_tokens,
    audio_temperature=1.5,
    audio_top_p=0.6,
    audio_top_k=50,
    audio_repetition_penalty=1.2,
    audio_tokenizer_source=args.codec_dir,
))
audio = np.array(result.audio, dtype=np.float32)
if audio.ndim > 1:
    audio = audio.mean(axis=0) if audio.shape[0] <= 2 else audio.reshape(-1)
audio = audio.reshape(-1)
audio.tofile(args.out)
emit(event="done", sample_rate=int(result.sample_rate), samples=int(audio.shape[0]), seconds=round(time.time() - started, 2))
`;

export async function hashFiles(paths: string[], signal?: AbortSignal): Promise<string> {
  const hash = createHash("sha256");
  for (const path of paths) {
    hash.update(`${path.split("/").at(-1)}\n`);
    await new Promise<void>((resolve, reject) => {
      const stream = createReadStream(path, { signal });
      stream.on("data", (chunk) => hash.update(chunk));
      stream.once("end", resolve);
      stream.once("error", reject);
    });
  }
  return hash.digest("hex");
}

export async function weightFiles(dir: string): Promise<string[]> {
  const names = (await readdir(dir)).filter((name) => name.endsWith(".safetensors")).sort();
  if (names.length === 0) throw new SoundRefusal(`No .safetensors weights in ${dir}.`);
  return names.map((name) => join(dir, name));
}

async function requireDir(path: string | undefined, label: string): Promise<string> {
  if (!path) throw new SoundRefusal(`${SOUND_MODEL_ROUTE} needs ${label}. Orvlet never downloads weights.`);
  const info = await stat(path).catch(() => null);
  if (!info?.isDirectory()) throw new SoundRefusal(`${label} "${path}" is not a directory.`);
  return path;
}


/** The qualified model's identity, checked from its own files before any job is recorded. */
export const SOUND_MODEL_TOTAL_PARAMETERS = 8355492864;

async function readJson(path: string): Promise<Record<string, any> | null> {
  try {
    const value = JSON.parse(await readFile(path, "utf8")) as unknown;
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, any>) : null;
  } catch {
    return null;
  }
}

/** Refuses a directory that is not the qualified MOSS-SoundEffect checkpoint (config + parameter count). */
export async function verifyModelIdentity(dir: string): Promise<void> {
  const config = await readJson(join(dir, "config.json"));
  const index = await readJson(join(dir, "model.safetensors.index.json"));
  const architectures: unknown = config?.architectures;
  const ok =
    config !== null &&
    config.model_type === "moss_tts_delay" &&
    Array.isArray(architectures) && architectures.includes("MossTTSDelayModel") &&
    config.language_config?._name_or_path === "Qwen/Qwen3-8B" &&
    config.sampling_rate === 24000 &&
    index?.metadata?.total_parameters === SOUND_MODEL_TOTAL_PARAMETERS;
  if (!ok) throw new SoundRefusal(`--model-dir "${dir}" is not ${SOUND_MODEL_ID}: config.json (moss_tts_delay, MossTTSDelayModel, Qwen3-8B language model, 24 kHz) or model.safetensors.index.json (${SOUND_MODEL_TOTAL_PARAMETERS} parameters) does not match. Nothing was recorded.`);
}

/** Refuses a directory that is not the qualified MOSS-Audio-Tokenizer codec. */
export async function verifyCodecIdentity(dir: string): Promise<void> {
  const config = await readJson(join(dir, "config.json"));
  const architectures: unknown = config?.architectures;
  const ok = config !== null && config.model_type === "moss-audio-tokenizer" && Array.isArray(architectures) && architectures.includes("MossAudioTokenizerModel") && config.sampling_rate === 24000;
  if (!ok) throw new SoundRefusal(`--codec-dir "${dir}" is not ${SOUND_MODEL_CODEC_ID}: config.json (moss-audio-tokenizer, MossAudioTokenizerModel, 24 kHz) does not match. Nothing was recorded.`);
}

/** Refuses an interpreter that cannot start, before a job is recorded or helper.py is written. */
export async function verifyPythonStartable(python: string, env: Readonly<Record<string, string | undefined>> | undefined): Promise<void> {
  const candidates = python.includes("/") ? [python] : (env?.PATH ?? process.env.PATH ?? "").split(delimiter).filter(Boolean).map((entry) => join(entry, python));
  for (const candidate of candidates) {
    const info = await stat(isAbsolute(candidate) ? candidate : join(process.cwd(), candidate)).catch(() => null);
    if (info?.isFile() && (await access(candidate, constants.X_OK).then(() => true, () => false))) return;
  }
  throw new SoundRefusal(`--python "${python}" is not an executable file. Nothing was recorded.`);
}

const finish = (project: SoundProject, job: SoundJob): SoundProject => ({ ...project, jobs: project.jobs.map((candidate) => (candidate.id === job.id ? job : candidate)) });

export interface SoundModelSession {
  helperSource: string;
  manifest: string;
  settings: Record<string, string | number | boolean>;
  check(): Promise<void>;
  generate(request: { prompt: string; tokens: number; max_tokens: number; seed: number; out: string }, signal: AbortSignal): Promise<HelperEvent>;
}

/** `orvlet sound generate --route mlx.moss-soundeffect/1 ...` */
export async function runModelGenerate(context: SoundCommandContext, dir: string, values: SoundOptions, session?: SoundModelSession): Promise<number> {
  const now = context.now ?? (() => new Date());
  const { project } = await loadProject(dir);
  const duration = numberOption(values.duration, "--duration");
  const seed = numberOption(values.seed, "--seed", 1);
  if (!Number.isInteger(seed) || seed < 0) throw new SoundUsageError("--seed must be a non-negative integer.");
  const prompt = values.prompt?.trim();
  try {
    admitModelRequest({ prompt, durationSeconds: duration, loop: values.loop === true });
  } catch (error) {
    if (error instanceof SoundRouteError) throw new SoundRefusal(error.message);
    throw error;
  }
  if (values.endpoint) throw new SoundRefusal(`${SOUND_MODEL_ROUTE} is local and cannot be combined with --endpoint.`);
  const python = values.python ?? context.env?.ORVLET_SOUND_PYTHON;
  if (!python) throw new SoundRefusal("Set --python or ORVLET_SOUND_PYTHON to a Python with mlx-audio installed.");
  const modelDir = await requireDir(values["model-dir"] ?? context.env?.ORVLET_SOUND_MODEL_DIR, `--model-dir (${SOUND_MODEL_ID})`);
  const codecDir = await requireDir(values["codec-dir"] ?? context.env?.ORVLET_SOUND_CODEC_DIR, `--codec-dir (${SOUND_MODEL_CODEC_ID})`);
  await verifyModelIdentity(modelDir);
  await verifyCodecIdentity(codecDir);
  await verifyPythonStartable(python, context.env);
  const kind = values.kind?.trim() || "model";
  const id = values.id ?? nextId(project.assets.map((asset) => asset.id), kind.toLowerCase().replace(/[^a-z0-9]+/gu, "-").replace(/^-+|-+$/gu, "") || "model");
  if (!SOUND_ID_PATTERN.test(id)) throw new SoundUsageError(`--id must match ${SOUND_ID_PATTERN.source}.`);
  if (project.assets.some((asset) => asset.id === id)) throw new SoundRefusal(`Asset "${id}" already exists.`);
  const startedAt = now();
  const tokens = Math.round(duration * SOUND_MODEL_TOKENS_PER_SECOND);
  const maxTokens = Math.max(tokens + 64, Math.round(tokens * 1.5));
  const helperSha256 = sha256Hex(Buffer.from(session?.helperSource ?? SOUND_MODEL_HELPER_SOURCE));
  const job: SoundJob = {
    id: nextId(project.jobs.map((candidate) => candidate.id), "job"),
    route: SOUND_MODEL_ROUTE,
    state: "running",
    request: { kind, prompt: prompt as string, durationSeconds: duration, seed, tokens, loop: false, helperSha256, ...session?.settings },
    requestedAt: startedAt.toISOString(),
  };
  const running = { ...project, jobs: [...project.jobs, job] };
  await saveProject(dir, running);
  const jobDir = join(projectPaths(dir).root, "jobs", job.id);
  const controller = new AbortController();
  const outer = context.signal;
  const onOuterAbort = () => controller.abort();
  if (outer?.aborted) controller.abort();
  else outer?.addEventListener("abort", onOuterAbort, { once: true });
  const onSigint = () => controller.abort();
  process.once("SIGINT", onSigint);
  process.once("SIGTERM", onSigint);
  try {
    await mkdir(jobDir, { recursive: true });
    const helperPath = join(jobDir, "helper.py");
    const rawPath = join(jobDir, "output.f32");
    if (session) await writeFile(join(jobDir, "session-identity.json"), session.manifest);
    await writeFile(helperPath, session?.helperSource ?? SOUND_MODEL_HELPER_SOURCE);
    const events: HelperEvent[] = [];
    await session?.check();
    const run = session ? await (async () => {
      try {
        const event = await session.generate({ prompt: prompt as string, tokens, max_tokens: maxTokens, seed, out: rawPath }, controller.signal);
        events.push(event);
        return { cancelled: controller.signal.aborted };
      } catch (error) {
        if (controller.signal.aborted) return { cancelled: true };
        throw error;
      }
    })() : await runHelper({
      python,
      args: [helperPath, "--model-dir", modelDir, "--codec-dir", codecDir, "--prompt", prompt as string, "--tokens", String(tokens), "--max-tokens", String(maxTokens), "--seed", String(seed), "--out", rawPath],
      signal: controller.signal,
      onEvent: (event) => {
        events.push(event);
        if (event.event === "loaded" || event.event === "done") context.stderr.write(`  model ${event.event}${typeof event.seconds === "number" ? ` in ${event.seconds} s` : ""}\n`);
      },
    });
    if (run.cancelled) {
      await saveProject(dir, finish(running, { ...job, state: "canceled", error: "Canceled; the helper process group was stopped. No asset or clip was added.", finishedAt: now().toISOString() }));
      context.stderr.write("orvlet sound: canceled. The job is recorded as canceled; no clip was added.\n");
      return 130;
    }
    const done = events.find((event) => event.event === "done");
    if (!done || typeof done.sample_rate !== "number" || typeof done.samples !== "number") throw new SoundRefusal("The model helper finished without a result.");
    await session?.check();
    if (done.sample_rate !== 24000 || !Number.isSafeInteger(done.samples) || done.samples <= 0 || done.samples > 24000 * 30) throw new SoundRefusal("Invalid model result dimensions.");
    const rawInfo = await stat(rawPath);
    if (rawInfo.size !== done.samples * 4) throw new SoundRefusal("Invalid model result byte count.");
    const raw = await readFile(rawPath);
    const modelSamples = new Float32Array(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength));
    if (modelSamples.length !== done.samples || modelSamples.length === 0) throw new SoundRefusal(`The helper reported ${String(done.samples)} samples but wrote ${modelSamples.length}; nothing was promoted.`);
    let peak = 0;
    for (const value of modelSamples) {
      if (!Number.isFinite(value)) throw new SoundRefusal("The model output contains a non-finite sample; nothing was promoted.");
      peak = Math.max(peak, Math.abs(value));
    }
    if (peak < 1e-4) throw new SoundRefusal("The model returned silence; the job is recorded as failed and no asset was added.");
    const modelRate = Number(done.sample_rate);
    const resampled = modelRate === project.sampleRate ? modelSamples : (resampleAudio({ sampleRate: modelRate, channels: [modelSamples] }, project.sampleRate).channels[0] as Float32Array);
    const wav = encodeWavMono16(quantize16(resampled).pcm, project.sampleRate);
    const stored = decodeWavMono16(wav).samples;
    const levels = measureLevels(stored);
    const weights = await weightFiles(modelDir);
    const [modelSha256, codecSha256] = session ? [String(session.settings.modelWeightsSha256), String(session.settings.codecWeightsSha256)] : await Promise.all([hashFiles(weights), hashFiles(await weightFiles(codecDir))]);
    const asset: SoundAsset = {
      id,
      file: `assets/${id}.wav`,
      sha256: sha256Hex(wav),
      bytes: wav.byteLength,
      samples: stored.length,
      durationSeconds: stored.length / project.sampleRate,
      peakDbfs: levels.peakDbfs,
      rmsDbfs: levels.rmsDbfs,
      integratedLufs: measureLoudness(stored, project.sampleRate).integratedLufs,
      loopable: false,
      source: {
        route: SOUND_MODEL_ROUTE,
        kind,
        prompt: prompt as string,
        seed,
        settings: { requestedDurationSeconds: duration, tokens, modelSampleRate: modelRate, resampledToHz: project.sampleRate, resampled: modelRate !== project.sampleRate, helperSha256, modelWeightsSha256: modelSha256, codecWeightsSha256: codecSha256, ...session?.settings },
      },
      provenance: { routeId: SOUND_MODEL_ROUTE, model: SOUND_MODEL_ID, license: "Apache-2.0 (OpenMOSS-Team/MOSS-SoundEffect and MOSS-Audio-Tokenizer); generated audio is a model estimate, check the output rights yourself" },
      createdAt: startedAt.toISOString(),
    };
    controller.signal.throwIfAborted();
    await session?.check();
    await writeAsset(dir, asset.file, wav);
    await saveProject(dir, finish({ ...running, assets: [...running.assets, asset] }, { ...job, state: "completed", assetId: asset.id, finishedAt: now().toISOString() }));
    await rm(rawPath, { force: true });
    context.stdout.write(
      `Generated ${asset.id} with ${SOUND_MODEL_ID}: ${asset.durationSeconds.toFixed(3)} s (requested ${duration} s), peak ${asset.peakDbfs} dBFS, RMS ${asset.rmsDbfs} dBFS, ${asset.integratedLufs === null || asset.integratedLufs === undefined ? "loudness silent" : `${asset.integratedLufs} LUFS`}\n  ${asset.file}  sha256 ${asset.sha256}\n  route ${SOUND_MODEL_ROUTE} (learned model; ${modelRate} Hz resampled to ${project.sampleRate} Hz; weights sha256 ${modelSha256.slice(0, 16)}...)\n  A generated sound is a model estimate; listen before use.\n`,
    );
    return 0;
  } catch (error) {
    if (controller.signal.aborted) {
      await saveProject(dir, finish(running, { ...job, state: "canceled", error: "Canceled; no asset was added.", finishedAt: now().toISOString() }));
      return 130;
    }
    const message = error instanceof Error ? error.message : String(error);
    await saveProject(dir, finish(running, { ...job, state: "failed", error: message.slice(0, 500), finishedAt: now().toISOString() }));
    if (error instanceof AudioCommandError) throw new SoundRefusal(message);
    throw error;
  } finally {
    outer?.removeEventListener("abort", onOuterAbort);
    process.removeListener("SIGINT", onSigint);
    process.removeListener("SIGTERM", onSigint);
  }
}
