// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Audio studio routes (specs/audio-studio.md, "Routes"): the user's `<data>/audio-routes/v1/routes.json`
// names one local Python and the local model folders. A route is offered only when its files are
// there; Orvlet never downloads weights, never installs packages and never falls back to another
// route. Every route is local: the audio never leaves this Mac.
import { access, mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { z } from "zod";
import { audioRoutesConfigSchema, type AudioRoutesConfig, type AudioStudioRoute } from "@orvlet/shared/audio-studio";

const absolutePath = z.string().min(2).max(4096).refine((value) => value.startsWith("/") && !value.includes("\0"), "an absolute path");

export const extendedAudioRoutesConfigSchema = z
  .object({
    version: z.literal(1),
    python: absolutePath.optional(),
    /** yue2.cpp's built `yue-synth` binary (the local-yue2 route). */
    yue2Synth: absolutePath.optional(),
    models: z
      .object({
        musicgen: absolutePath.optional(),
        melRoformer: absolutePath.optional(),
        htdemucs: absolutePath.optional(),
        samAudio: absolutePath.optional(),
        deepFilterNet: absolutePath.optional(),
        whisper: absolutePath.optional(),
        yue2: absolutePath.optional(),
        mossSoundEffect: absolutePath.optional(),
        mossAudioTokenizer: absolutePath.optional(),
      })
      .strict()
      .default({}),
  })
  .strict();

export type ExtendedAudioRoutesConfig = z.infer<typeof extendedAudioRoutesConfigSchema>;
export type ExtendedAudioStudioRoute =
  | (AudioStudioRoute & { vocals?: boolean })
  | (Omit<AudioStudioRoute, "area"> & { area: "sound-effect"; vocals?: boolean });

export const EMPTY_AUDIO_ROUTES: AudioRoutesConfig = { version: 1, models: {} };
export const EMPTY_EXTENDED_AUDIO_ROUTES: ExtendedAudioRoutesConfig = { version: 1, models: {} };

async function present(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

/** Reads the routes file; a missing file is an empty configuration, an invalid one is reported. */
export async function loadAudioRoutes(file: string): Promise<{ config: AudioRoutesConfig; problem?: string }> {
  let raw: string;
  try {
    raw = await readFile(file, "utf8");
  } catch {
    return { config: EMPTY_AUDIO_ROUTES };
  }
  try {
    const json: unknown = JSON.parse(raw);
    const parsed = audioRoutesConfigSchema.safeParse(json);
    if (parsed.success) return { config: parsed.data };
    // The same file may carry the extended routes (YuE2, MOSS-SoundEffect); the base routes read their own part of it.
    const extended = extendedAudioRoutesConfigSchema.safeParse(json);
    if (extended.success) return { config: baseAudioRoutes(extended.data) };
    return { config: EMPTY_AUDIO_ROUTES, problem: `The audio routes file is invalid: ${parsed.error.issues[0]?.message ?? "unknown problem"}.` };
  } catch {
    return { config: EMPTY_AUDIO_ROUTES, problem: "The audio routes file is not JSON." };
  }
}

export async function saveAudioRoutes(file: string, config: AudioRoutesConfig): Promise<void> {
  const parsed = audioRoutesConfigSchema.parse(config);
  await mkdir(dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify(parsed, null, 2)}\n`, { mode: 0o600 });
  await rename(temporary, file);
}

interface RouteSpec {
  id: string;
  area: AudioStudioRoute["area"];
  label: string;
  model?: keyof AudioRoutesConfig["models"];
  files: string[];
  needsPython: boolean;
  modelLabel?: string;
  license?: string;
  limits: string;
  stems?: string[];
  textGuided?: boolean;
}

export const AUDIO_STUDIO_ROUTE_SPECS: readonly RouteSpec[] = [
  {
    id: "notation-synth",
    area: "song",
    label: "Notation synthesizer (built in)",
    files: [],
    needsPython: false,
    modelLabel: "orvlet/notation-synth-v1",
    license: "Orvlet (Apache-2.0)",
    limits: "Deterministic instrument render of the notes, with stems. It never sings: lyrics stay text and MIDI lyric events.",
  },
  {
    id: "local-musicgen",
    area: "song",
    label: "MusicGen small (local model)",
    model: "musicgen",
    files: ["config.json", "model.safetensors"],
    needsPython: true,
    modelLabel: "facebook/musicgen-small",
    license: "CC-BY-NC-4.0 weights (non-commercial use only); transformers code Apache-2.0",
    limits:
      "Text-conditioned instrumental generation at 32 kHz mono, at most 30 s. It follows the prompt built from the title, key, tempo, sections and style references, not the notes; it returns one mix (no stems) and does not sing the lyrics.",
  },
  {
    id: "mlx-mel-roformer",
    area: "separation",
    label: "Vocals and instrumental (Mel-Band RoFormer)",
    model: "melRoformer",
    files: ["config.json", "model.safetensors"],
    needsPython: true,
    modelLabel: "mlx-community/mel-roformer-kim-vocal-2-mlx",
    license: "MIT",
    limits: "Model estimate of the vocal stem; the residual holds everything else, including vocal remnants.",
    stems: ["vocals"],
  },
  {
    id: "torch-htdemucs",
    area: "separation",
    label: "Drums, bass, other, vocals (HTDemucs v4)",
    model: "htdemucs",
    files: ["955717e8-8726e21a.th", "htdemucs.yaml"],
    needsPython: true,
    modelLabel: "Meta HTDemucs v4 (htdemucs 955717e8)",
    license: "MIT",
    limits: "Model estimate of one musical stem; the residual holds the other stems and anything misplaced.",
    stems: ["drums", "bass", "other", "vocals"],
  },
  {
    id: "mlx-sam-audio",
    area: "separation",
    label: "Text-guided separation (SAM-Audio base)",
    model: "samAudio",
    files: ["config.json", "model-00001-of-00001.safetensors"],
    needsPython: true,
    modelLabel: "mlx-community/sam-audio-base",
    license: "SAM License (Meta)",
    limits: "Generative, resynthesized mono 48 kHz estimate of the described sound; the residual is the exact remainder of the source.",
    textGuided: true,
  },
  {
    id: "mlx-deepfilternet",
    area: "restoration",
    label: "Speech restoration (DeepFilterNet v3)",
    model: "deepFilterNet",
    files: ["config.json", "model.safetensors"],
    needsPython: true,
    modelLabel: "mlx-community/DeepFilterNet-mlx v3",
    license: "MIT",
    limits: "Synthetic speech enhancement; it can change timbre and cannot restore masked content.",
  },
  {
    id: "engine-whisper-asr",
    area: "dubbing",
    label: "Intelligibility check (Whisper through the Orvlet Engine)",
    model: "whisper",
    files: ["config.json", "model.safetensors"],
    needsPython: false,
    modelLabel: "openai/whisper-tiny (original Safetensors checkpoint)",
    license: "Apache-2.0",
    limits: "An independent recognizer's transcript of each dubbed line; a tiny model mishears names and short words.",
  },
];

/** The Hugging Face hub cache the helpers read offline (`HF_HUB_CACHE`, `HF_HOME`/hub, or ~/.cache/huggingface/hub). */
export function huggingFaceHubCache(env: Record<string, string | undefined>): string {
  if (env.HF_HUB_CACHE?.trim()) return env.HF_HUB_CACHE.trim();
  if (env.HF_HOME?.trim()) return join(env.HF_HOME.trim(), "hub");
  return join(env.HOME?.trim() || homedir(), ".cache", "huggingface", "hub");
}

/**
 * A text encoder the model folder names by Hugging Face id (SAM-Audio's `text_encoder.name`, for
 * example `t5-base`) is loaded from the hub cache, never downloaded: the route is available only when
 * a snapshot of it is there.
 */
async function missingTextEncoder(folder: string, env: Record<string, string | undefined>): Promise<string | undefined> {
  let name: unknown;
  try {
    name = (JSON.parse(await readFile(join(folder, "config.json"), "utf8")) as { text_encoder?: { name?: unknown } }).text_encoder?.name;
  } catch {
    return undefined;
  }
  if (typeof name !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]*(\/[A-Za-z0-9][A-Za-z0-9._-]*)?$/u.test(name)) return undefined;
  const cache = huggingFaceHubCache(env);
  const snapshots = join(cache, `models--${name.replace("/", "--")}`, "snapshots");
  // A usable snapshot has its config and its weights (followed through the cache's symbolic links).
  for (const snapshot of await readdir(snapshots).catch(() => [] as string[])) {
    const dir = join(snapshots, snapshot);
    if ((await present(join(dir, "config.json"))) && ((await present(join(dir, "model.safetensors"))) || (await present(join(dir, "pytorch_model.bin"))))) return undefined;
  }
  return `Its text encoder ${name} is not in the Hugging Face cache (${cache}); Orvlet does not download it.`;
}

/** The routes with their availability under `config`. */
export async function describeAudioRoutes(
  config: AudioRoutesConfig,
  extra: { engine: boolean; env?: Record<string, string | undefined> },
): Promise<AudioStudioRoute[]> {
  const env = extra.env ?? process.env;
  const pythonOk = config.python !== undefined && (await present(config.python));
  const out: AudioStudioRoute[] = [];
  for (const spec of AUDIO_STUDIO_ROUTE_SPECS) {
    let reason: string | undefined;
    const folder = spec.model ? config.models[spec.model] : undefined;
    if (spec.model && !folder) reason = `Set the ${spec.model} model folder in the audio routes.`;
    else if (folder) {
      for (const name of spec.files) if (!(await present(join(folder, name)))) reason ??= `${folder} has no ${name}.`;
    }
    if (!reason && folder && spec.textGuided) reason = await missingTextEncoder(folder, env);
    if (!reason && spec.needsPython && !pythonOk) reason = config.python ? `${config.python} does not exist.` : "Set the local Python in the audio routes.";
    if (!reason && spec.id === "engine-whisper-asr" && !extra.engine) reason = "Needs the Orvlet Engine (desktop app on this Mac).";
    out.push({
      id: spec.id,
      area: spec.area,
      label: spec.label,
      available: reason === undefined,
      ...(reason ? { reason } : {}),
      ...(spec.modelLabel ? { model: spec.modelLabel } : {}),
      ...(spec.license ? { license: spec.license } : {}),
      limits: spec.limits,
      ...(spec.stems ? { stems: spec.stems } : {}),
      ...(spec.textGuided ? { textGuided: true } : {}),
      local: true,
    });
  }
  return out;
}

export async function loadExtendedAudioRoutes(file: string): Promise<{ config: ExtendedAudioRoutesConfig; problem?: string }> {
  let raw: string;
  try {
    raw = await readFile(file, "utf8");
  } catch {
    return { config: EMPTY_EXTENDED_AUDIO_ROUTES };
  }
  try {
    const parsed = extendedAudioRoutesConfigSchema.safeParse(JSON.parse(raw));
    if (parsed.success) return { config: parsed.data };
    return { config: EMPTY_EXTENDED_AUDIO_ROUTES, problem: `The audio routes file is invalid: ${parsed.error.issues[0]?.message ?? "unknown problem"}.` };
  } catch {
    return { config: EMPTY_EXTENDED_AUDIO_ROUTES, problem: "The audio routes file is not JSON." };
  }
}

export async function saveExtendedAudioRoutes(file: string, config: ExtendedAudioRoutesConfig): Promise<void> {
  const parsed = extendedAudioRoutesConfigSchema.parse(config);
  await mkdir(dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify(parsed, null, 2)}\n`, { mode: 0o600 });
  await rename(temporary, file);
}

/** The base routes' part of an extended routes file. */
export function baseAudioRoutes(config: ExtendedAudioRoutesConfig): AudioRoutesConfig {
  return {
    version: 1,
    ...(config.python ? { python: config.python } : {}),
    models: {
      ...(config.models.musicgen ? { musicgen: config.models.musicgen } : {}),
      ...(config.models.melRoformer ? { melRoformer: config.models.melRoformer } : {}),
      ...(config.models.htdemucs ? { htdemucs: config.models.htdemucs } : {}),
      ...(config.models.samAudio ? { samAudio: config.models.samAudio } : {}),
      ...(config.models.deepFilterNet ? { deepFilterNet: config.models.deepFilterNet } : {}),
      ...(config.models.whisper ? { whisper: config.models.whisper } : {}),
    },
  };
}

export async function describeExtendedAudioRoutes(
  config: ExtendedAudioRoutesConfig,
  extra: { engine: boolean; env?: Record<string, string | undefined> },
): Promise<ExtendedAudioStudioRoute[]> {
  const out: ExtendedAudioStudioRoute[] = await describeAudioRoutes(baseAudioRoutes(config), extra);
  const pythonOk = config.python !== undefined && (await present(config.python));

  const yue2Dir = config.models.yue2;
  let yue2Reason: string | undefined;
  if (!yue2Dir) yue2Reason = "Set the yue2 model folder in the audio routes.";
  else if (!(await present(yue2Dir))) yue2Reason = `${yue2Dir} does not exist.`;
  else if (!(await present(join(yue2Dir, "YuE2-3B-Q8_0.gguf"))) || !(await present(join(yue2Dir, "YuE2-Vae-F32.gguf")))) yue2Reason = `${yue2Dir} needs YuE2-3B-Q8_0.gguf and YuE2-Vae-F32.gguf.`;
  else if (!config.yue2Synth) yue2Reason = "Set yue2Synth (the built yue-synth of yue2.cpp) in the audio routes.";
  else if (!(await present(config.yue2Synth))) yue2Reason = `${config.yue2Synth} does not exist.`;
  else if (!pythonOk) yue2Reason = config.python ? `${config.python} does not exist.` : "Set the local Python in the audio routes.";
  out.push({
    id: "local-yue2",
    area: "song",
    label: "YuE2 singing with lyrics (local model)",
    available: yue2Reason === undefined,
    ...(yue2Reason ? { reason: yue2Reason } : {}),
    model: "m-a-p/YuE2-3B (Q8_0 GGUF, yue2.cpp)",
    license: "CC-BY-NC-4.0 (non-commercial)",
    limits: "Sings the lyrics to the song's own melody score, up to 300 s; needs lyrics and a melody or vocal-notation track.",
    vocals: true,
    local: true,
  });

  const mossDir = config.models.mossSoundEffect;
  const codecDir = config.models.mossAudioTokenizer ?? (mossDir ? join(dirname(mossDir), "OpenMOSS-Team--MOSS-Audio-Tokenizer") : undefined);
  let mossReason: string | undefined;
  if (!mossDir) mossReason = "Set the mossSoundEffect model folder in the audio routes.";
  else if (!(await present(join(mossDir, "config.json")))) mossReason = `${mossDir} has no config.json.`;
  else if (!codecDir || !(await present(join(codecDir, "config.json")))) mossReason = "MOSS-Audio-Tokenizer folder (with config.json) is missing.";
  else if (!pythonOk) mossReason = config.python ? `${config.python} does not exist.` : "Set the local Python in the audio routes.";
  out.push({
    id: "mlx-moss-soundeffect",
    area: "sound-effect",
    label: "MOSS-SoundEffect SFX generator (local MLX)",
    available: mossReason === undefined,
    ...(mossReason ? { reason: mossReason } : {}),
    model: "OpenMOSS-Team/MOSS-SoundEffect",
    license: "Apache-2.0",
    limits: "Offline text-guided ambient and sound-effect generation via MOSS-SoundEffect and MOSS-Audio-Tokenizer.",
    local: true,
  });

  return out;
}
