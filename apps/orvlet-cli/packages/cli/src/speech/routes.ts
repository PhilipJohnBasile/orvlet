// Local speech routes (specs/local-speech-routes.md, "Routes"): which model folder each route needs
// and how the folder is checked before any process starts.
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import {
  detectOpenSpeechConfigJson,
  detectOpenSpeechConfigYaml,
  isOpenSpeechRouteId,
  type DiscoveredOpenSpeechCheckpoint,
} from "@orvlet/shared/open-speech-models";
import { SpeechCommandError } from "./profiles.js";

export interface SpeechRoute {
  id: string;
  task: "speak" | "clone" | "design" | "transcribe";
  helperTask: "kokoro" | "clone" | "design" | "sensevoice" | "mlxtts" | "mlxstt" | "maya2" | "indextts2";
  modelLabel: string;
  licence: string;
  /** Files the model folder must hold; the first is checked first. */
  modelFiles: readonly string[];
  needs: string;
  /** The model clones a reference voice: say needs a consented --profile or --designed-voice. */
  reference?: boolean;
  /** Present when local checkpoint discovery ran (`speech routes --discover` or configured model folders). */
  discovered?: DiscoveredOpenSpeechCheckpoint;
}

const CORE_SPEECH_ROUTES: readonly SpeechRoute[] = [
  {
    id: "kokoro",
    task: "speak",
    helperTask: "kokoro",
    modelLabel: "Kokoro-82M (mlx-community/Kokoro-82M-bf16)",
    licence: "Apache-2.0",
    modelFiles: ["kokoro-v1_0.safetensors", "config.json"],
    needs: "mlx-audio and misaki[en] with the en_core_web_sm spaCy model",
  },
  {
    id: "qwen3-tts-clone",
    task: "clone",
    helperTask: "clone",
    reference: true,
    modelLabel: "Qwen3-TTS 12Hz Base, reference-conditioned (mlx-community/Qwen3-TTS-12Hz-0.6B-Base-bf16 or 1.7B-Base)",
    licence: "Apache-2.0",
    modelFiles: ["model.safetensors", "config.json", "speech_tokenizer/model.safetensors"],
    needs: "mlx-audio",
  },
  {
    id: "qwen3-tts-design",
    task: "design",
    helperTask: "design",
    modelLabel: "Qwen3-TTS 12Hz VoiceDesign, voice from a text description (mlx-community/Qwen3-TTS-12Hz-1.7B-VoiceDesign-bf16)",
    licence: "Apache-2.0",
    modelFiles: ["model.safetensors", "config.json", "speech_tokenizer/model.safetensors"],
    needs: "mlx-audio",
  },
  {
    // Row 2717: maya-research/maya2-native, ported to MLX (tools/maya2-mlx, specs/maya2-native-mlx.md). Named voices only.
    id: "maya2-native",
    task: "speak",
    helperTask: "maya2",
    modelLabel: "Maya 2 Native (maya-research/maya2-native or its mlx-audio conversion), named voices, 12 Indian languages and English",
    licence: "Apache-2.0",
    modelFiles: ["model-00001-of-00002.safetensors", "maya3_config.json", "voices/voices.json", "backbone/config.json"],
    needs: "mlx, mlx-lm, mlx-audio, transformers and the Mimi codec checkpoint (kyutai tokenizer-e351c8d8-checkpoint125) in the model folder's codec/ or the local Hugging Face cache",
  },
  {
    id: "sensevoice",
    task: "transcribe",
    helperTask: "sensevoice",
    modelLabel: "SenseVoice Small (mlx-community/SenseVoiceSmall)",
    licence: "FunASR Model License (https://github.com/modelscope/FunASR/blob/main/MODEL_LICENSE)",
    modelFiles: ["model.safetensors", "config.json", "am.mvn", "chn_jpn_yue_eng_ko_spectok.bpe.model"],
    needs: "mlx-audio",
  },
];

// Further open mlx-audio speech models (rows 2991 and 2415). They share one generic helper task; the
// model folder is loaded by mlx-audio from its own config, and every run reports a real-time factor.
const generic = (
  id: string,
  task: "speak" | "transcribe",
  modelLabel: string,
  licence: string,
  modelFiles: readonly string[],
): SpeechRoute => ({ id, task, helperTask: task === "speak" ? "mlxtts" : "mlxstt", modelLabel, licence, modelFiles, needs: "mlx-audio" });

export const SPEECH_ROUTES: readonly SpeechRoute[] = [
  ...CORE_SPEECH_ROUTES,
  { ...generic("indextts", "speak", "IndexTTS (mlx-community/IndexTTS), reference voice", "Apache-2.0", ["config.json"]), reference: true },
  {
    id: "indextts2",
    task: "speak",
    helperTask: "indextts2",
    reference: true,
    modelLabel: "IndexTTS2 (mlx-community/index-tts2-mlx), reference voice",
    licence: "bilibili Model Use License Agreement (read LICENSE.txt before use)",
    modelFiles: ["config.yaml", "gpt.safetensors", "s2mel.safetensors", "bpe.model", "bigvgan/model.safetensors"],
    needs: "an IndexTTS2 MLX runtime (mlx-indextts or mlx-audio with indextts2 support), PyYAML and sentencepiece",
  },
  generic("voxcpm2", "speak", "VoxCPM2 (mlx-community/VoxCPM2-4bit)", "Apache-2.0", ["config.json"]),
  generic("zonos2", "speak", "Zonos 2 (mlx-community/Zyphra-ZONOS2)", "Apache-2.0", ["config.json"]),
  generic("fish-s2-pro", "speak", "Fish Audio S2 Pro (mlx-community/fish-audio-s2-pro-8bit)", "Fish Audio Research License (read before use)", ["config.json"]),
  generic("ming3-asr", "transcribe", "Ming 3.0 ASR tiny (mlx-community/Ming-3.0-asr-tiny-4bit)", "Apache-2.0", ["config.json"]),
  generic("granite-speech5", "transcribe", "Granite-Speech 5.0 470M TurboCTC (ibm-granite/granite-speech-5.0-470m-turboctc)", "Apache-2.0", ["config.json"]),
  generic("phonon2", "transcribe", "Gradium Phonon 2 (mlx-community/Phonon-2)", "CC-BY-4.0", ["config.json"]),
  // Row 2923: the rest of the local speech suite on the same generic mlx-audio helper tasks.
  generic("whisper", "transcribe", "Whisper large-v3-turbo (mlx-community/whisper-large-v3-turbo)", "MIT", ["config.json"]),
  generic("canary", "transcribe", "Canary 1B v2 (nvidia/canary-1b-v2, MLX conversion CogniSoftOrg/canary-1b-v2-mlx-bf16)", "CC-BY-4.0", ["config.json"]),
  generic("qwen3-asr", "transcribe", "Qwen3-ASR 0.6B (mlx-community/Qwen3-ASR-0.6B-8bit)", "Apache-2.0", ["config.json"]),
  generic("moonshine", "transcribe", "Moonshine base (UsefulSensors/moonshine-base)", "MIT", ["config.json", "tokenizer.json"]),
  generic(
    "nemotron-asr",
    "transcribe",
    "Nemotron 3.5 ASR streaming 0.6B (mlx-community/nemotron-3.5-asr-streaming-0.6b-8bit)",
    "NVIDIA Open Model License (read before use)",
    ["config.json", "tokenizer.model"],
  ),
  generic("omnivoice", "speak", "OmniVoice (k2-fsa/OmniVoice), zero-shot voice", "Apache-2.0", ["config.json"]),
];

export function speechRoute(id: string, task: SpeechRoute["task"]): SpeechRoute {
  const route = SPEECH_ROUTES.find((candidate) => candidate.id === id);
  if (!route) throw new SpeechCommandError(`Unknown route "${id}". Routes: ${SPEECH_ROUTES.map((r) => r.id).join(", ")}.`, 2);
  if (route.task !== task) throw new SpeechCommandError(`Route ${id} is a ${route.task} route, not ${task}.`, 2);
  return route;
}

/**
 * Checks the model folder before any process starts: every required file present, Qwen3-TTS Base vs
 * VoiceDesign checkpoint validation, and architecture consistency for open speech routes.
 */
/** mlx-audio's conversion of maya2-native (for example aruntemme/maya2-native-mlx-8bit): config.json declares model_type maya2. */
export const MAYA2_CONVERTED_MODEL_FILES = ["model.safetensors", "config.json", "voices/voices.json", "backbone/config.json"] as const;

async function isConvertedMaya2Folder(modelDir: string): Promise<boolean> {
  for (const name of MAYA2_CONVERTED_MODEL_FILES) {
    if (!(await stat(join(modelDir, name)).catch(() => null))?.isFile()) return false;
  }
  try {
    const config = JSON.parse(await readFile(join(modelDir, "config.json"), "utf8")) as { model_type?: unknown };
    return config.model_type === "maya2";
  } catch {
    return false;
  }
}

export async function checkModelFolder(route: SpeechRoute, modelDir: string | undefined): Promise<string> {
  if (!modelDir) {
    throw new SpeechCommandError(`model-missing: route ${route.id} needs --model-dir, a local ${route.modelLabel} folder; nothing is downloaded.`, 1, "model-missing");
  }
  if (route.id === "maya2-native" && (await isConvertedMaya2Folder(modelDir))) return join(modelDir, "model.safetensors");
  for (const name of route.modelFiles) {
    if (!(await stat(join(modelDir, name)).catch(() => null))?.isFile()) {
      throw new SpeechCommandError(`model-missing: the ${route.id} model folder needs ${route.modelFiles.join(", ")}: ${modelDir}`, 1, "model-missing");
    }
  }
  if (route.id === "qwen3-tts-clone" || route.id === "qwen3-tts-design") {
    const wanted = route.id === "qwen3-tts-clone" ? "base" : "voice_design";
    let config: { model_type?: unknown; tts_model_type?: unknown } = {};
    try {
      config = JSON.parse(await readFile(join(modelDir, "config.json"), "utf8")) as typeof config;
    } catch {
      // Refused below.
    }
    if (config.model_type === "qwen3_tts" && config.tts_model_type === wanted) return join(modelDir, route.modelFiles[0] as string);
    if (route.id === "qwen3-tts-design") {
      throw new SpeechCommandError(
        `model-not-voice-design: ${modelDir} is not a Qwen3-TTS VoiceDesign checkpoint (tts_model_type "${String(config.tts_model_type)}"); only VoiceDesign models make a voice from a description.`,
        1,
        "model-not-voice-design",
      );
    }
    throw new SpeechCommandError(
      `model-not-reference-conditioned: ${modelDir} is not a Qwen3-TTS Base checkpoint (tts_model_type "${String(config.tts_model_type)}"); only Base models take a reference voice.`,
      1,
      "model-not-reference-conditioned",
    );
  }
  if (isOpenSpeechRouteId(route.id)) {
    if (route.id === "indextts2") {
      const yaml = (await readFile(join(modelDir, "config.yaml"), "utf8").catch(() => "")).trim();
      if (yaml.length > 0) {
        const detected = detectOpenSpeechConfigYaml(yaml);
        if (!detected.ok) {
          throw new SpeechCommandError(
            `model-architecture-mismatch: ${modelDir} config.yaml does not describe an IndexTTS2 (s2mel + gpt) checkpoint.`,
            1,
            "model-architecture-mismatch",
          );
        }
      }
    } else {
      let parsed: unknown = {};
      try {
        parsed = JSON.parse(await readFile(join(modelDir, "config.json"), "utf8"));
      } catch {
        throw new SpeechCommandError(`model-architecture-unsupported: ${modelDir}/config.json is not valid JSON.`, 1, "model-architecture-unsupported");
      }
      const detected = detectOpenSpeechConfigJson(parsed);
      if (!detected.ok && detected.reason === "unsupported") {
        throw new SpeechCommandError(
          `model-architecture-unsupported: ${modelDir} declares model_type "${detected.rawModelType ?? "unknown"}", which is not supported by local speech route ${route.id}.`,
          1,
          "model-architecture-unsupported",
        );
      }
      if (detected.ok && detected.routeId !== route.id) {
        throw new SpeechCommandError(
          `model-architecture-mismatch: ${modelDir} is a ${detected.architecture} checkpoint (use --route ${detected.routeId}), not ${route.id}.`,
          1,
          "model-architecture-mismatch",
        );
      }
    }
  }
  return join(modelDir, route.modelFiles[0] as string);
}
