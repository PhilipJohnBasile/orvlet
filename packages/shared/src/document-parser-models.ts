// Document-parsing models the Library lists and installs (row 2634, specs/document-parser-library.md). Pure.
export interface DocumentParserCatalogEntry {
  /** `document` parsers (default), speech recognition (`asr`) or text to speech (`tts`); each becomes a Create route of its kind. */
  readonly kind?: "document" | "asr" | "tts";
  readonly id: string;
  readonly name: string;
  /** The Hub repository the engine downloads and records as the installed model's `repository`. */
  readonly repository: string;
  readonly approxBytes: number;
  readonly license: string;
  readonly note: string;
  /** The ORIGINAL repository is gated by its publisher: the user accepts the licence on Hugging Face, then downloads with their own token. */
  readonly gated?: { readonly licenseUrl: string };
  /** Reference-conditioned TTS checkpoints need a consented voice profile or designed voice, so zero-shot Media > Create marks them unavailable with the reason. */
  readonly referenceVoiceRequired?: boolean;
}

export const DOCUMENT_PARSER_CATALOG: readonly DocumentParserCatalogEntry[] = [
  { id: "oxr-1-0", name: "OXR-1.0 (SoMark)", repository: "bxespinozar/OXR-1.0-mlx-8bit", approxBytes: 2_200_000_000, license: "see the model card (SoMarkAI/OXR-1.0)", note: "Page to HTML tables and text, MLX 8-bit." },
  { id: "nemotron-3-5-parse", name: "Nemotron 3.5 Parse", repository: "geoHeil/Nemotron-3.5-Parse-MLX-4bit", approxBytes: 1_900_000_000, license: "NVIDIA open model licence (see the model card)", note: "Page to text, tables and layout classes, MLX 4-bit." },
];

/**
 * Speech models the Library lists and installs for Create routes (row 2923). Gated entries (Sesame CSM, Orpheus) list the publisher's
 * ORIGINAL repository: the card shows "Needs licence on Hugging Face" with the licence page, and downloads with the user's own token once
 * they accept. No community re-upload is ever used for a gated model.
 */
export const SPEECH_MODEL_CATALOG: readonly DocumentParserCatalogEntry[] = [
  { kind: "asr", id: "whisper-large-v3-turbo", name: "Whisper large-v3-turbo", repository: "mlx-community/whisper-large-v3-turbo-asr-fp16", approxBytes: 1_700_000_000, license: "MIT (openai/whisper-large-v3-turbo)", note: "Speech recognition with word timestamps, MLX fp16." },
  { kind: "asr", id: "parakeet-tdt-0-6b-v3", name: "Parakeet TDT 0.6B v3", repository: "mlx-community/parakeet-tdt-0.6b-v3", approxBytes: 2_500_000_000, license: "CC-BY-4.0 (nvidia/parakeet-tdt-0.6b-v3)", note: "Fast multilingual recognition with word timestamps." },
  { kind: "asr", id: "canary-1b-v2", name: "Canary 1B v2", repository: "CogniSoftOrg/canary-1b-v2-mlx-bf16", approxBytes: 2_100_000_000, license: "CC-BY-4.0 (nvidia/canary-1b-v2)", note: "Multilingual recognition and translation, MLX bf16." },
  { kind: "asr", id: "granite-speech-5-0-470m-turboctc", name: "Granite-Speech 5.0 470M TurboCTC", repository: "ibm-granite/granite-speech-5.0-470m-turboctc", approxBytes: 950_000_000, license: "Apache-2.0 (ibm-granite/granite-speech-5.0-470m-turboctc)", note: "470M TurboCTC recognition (1.2 s load, 0.46 s on 24 kHz clip)." },
  { kind: "asr", id: "phonon-2", name: "Gradium Phonon 2", repository: "mlx-community/Phonon-2", approxBytes: 1_100_000_000, license: "CC-BY-4.0 (gradium-ai/Phonon-2)", note: "Multilingual 24 kHz recognition (1.1 s load, 0.49 s on 24 kHz clip)." },
  { kind: "asr", id: "ming-3-0-asr-tiny-4bit", name: "Ming 3.0 ASR tiny 4-bit", repository: "mlx-community/Ming-3.0-asr-tiny-4bit", approxBytes: 5_800_000_000, license: "Apache-2.0 (inclusionAI/Ming-3.0-asr-tiny)", note: "Multilingual 4-bit MLX recognition (en, zh, ja, ko, yue)." },
  { kind: "tts", id: "kokoro-82m", name: "Kokoro 82M", repository: "mlx-community/Kokoro-82M-bf16", approxBytes: 330_000_000, license: "Apache-2.0 (hexgrad/Kokoro-82M)", note: "Small fast voice, MLX bf16." },
  { kind: "tts", id: "maya2-native", name: "Maya 2 Native", repository: "maya-research/maya2-native", approxBytes: 5_100_000_000, license: "Apache-2.0 (maya-research/maya2-native)", note: "20 named voices (Ahana, Ritvik, Kayal and others) for Indian languages and English, 24 kHz Mimi codec." },
  { kind: "tts", id: "csm-1b", name: "Sesame CSM 1B", repository: "sesame/csm-1b", approxBytes: 4_500_000_000, license: "Apache-2.0, gated by Sesame", note: "Conversational voice. Needs you to accept the licence on Hugging Face.", gated: { licenseUrl: "https://huggingface.co/sesame/csm-1b" } },
  { kind: "tts", id: "orpheus-3b", name: "Orpheus 3B", repository: "canopylabs/orpheus-3b-0.1-ft", approxBytes: 7_000_000_000, license: "Apache-2.0, gated by Canopy Labs", note: "Expressive voice. Needs you to accept the licence on Hugging Face.", gated: { licenseUrl: "https://huggingface.co/canopylabs/orpheus-3b-0.1-ft" } },
  { kind: "tts", id: "dia-1-6b", name: "Dia 1.6B", repository: "mlx-community/Dia-1.6B-fp16", approxBytes: 3_300_000_000, license: "Apache-2.0 (nari-labs/Dia-1.6B)", note: "Dialogue voice with speaker tags, MLX fp16." },
  { kind: "tts", id: "voxcpm2-4bit", name: "VoxCPM2 4-bit", repository: "mlx-community/VoxCPM2-4bit", approxBytes: 2_300_000_000, license: "Apache-2.0 (openbmb/VoxCPM2)", note: "2B multilingual 48 kHz flow-matching voice, MLX 4-bit." },
  { kind: "tts", id: "zonos2", name: "Zonos 2", repository: "mlx-community/Zyphra-ZONOS2", approxBytes: 15_330_000_000, license: "Apache-2.0 (Zyphra/ZONOS2)", note: "Sonic MoE 44.1 kHz voice; needs local descript-audio-codec-44khz." },
  { kind: "tts", id: "fish-audio-s2-pro-8bit", name: "Fish Audio S2 Pro 8-bit", repository: "mlx-community/fish-audio-s2-pro-8bit", approxBytes: 6_730_000_000, license: "Fish Audio Research License (non-commercial)", note: "5B Dual-AR 44.1 kHz voice with inline prosody tags, MLX 8-bit." },
  { kind: "tts", id: "indextts", name: "IndexTTS", repository: "mlx-community/IndexTTS", approxBytes: 999_000_000, license: "Apache-2.0 (IndexTeam/Index-TTS)", note: "24 kHz reference-conditioned voice; use with a consented profile or designed voice.", referenceVoiceRequired: true },
  { kind: "tts", id: "index-tts2-mlx", name: "IndexTTS2", repository: "mlx-community/index-tts2-mlx", approxBytes: 7_950_000_000, license: "bilibili Model Use License Agreement (read LICENSE.txt)", note: "22.05 kHz expressive reference-conditioned voice; needs an IndexTTS2 MLX runtime.", referenceVoiceRequired: true },
];

export interface DocumentParserModelLike {
  readonly id: string;
  readonly name: string;
  readonly path: string;
  readonly repository?: string | null | undefined;
}

export interface DocumentParserRow {
  readonly entry: DocumentParserCatalogEntry;
  readonly state: "not-installed" | "installed";
  readonly model?: DocumentParserModelLike;
}

function sameRepository(a: string | null | undefined, b: string): boolean {
  return typeof a === "string" && a.trim().toLowerCase() === b.toLowerCase();
}

/** A folder placed as `<owner>--<name>` (how Orvlet's own downloads and the owner's `huggingface-cli --local-dir` copies are named). */
function sameFolder(model: DocumentParserModelLike, repository: string): boolean {
  const slug = repository.replace("/", "--").toLowerCase();
  const leaf = (value: string) => value.split("/").filter(Boolean).at(-1)?.toLowerCase();
  return [model.id, model.name, leaf(model.path)].some((value) => typeof value === "string" && leaf(value) === slug);
}

function listCatalog(catalog: readonly DocumentParserCatalogEntry[], models: readonly DocumentParserModelLike[]): DocumentParserRow[] {
  return catalog.map((entry): DocumentParserRow => {
    const model = models.find((candidate) => sameRepository(candidate.repository, entry.repository)) ?? models.find((candidate) => sameFolder(candidate, entry.repository));
    return model ? { entry, state: "installed", model } : { entry, state: "not-installed" };
  });
}

/** Each catalog entry with the library model that installs it, if any. */
export function listDocumentParsers(models: readonly DocumentParserModelLike[]): DocumentParserRow[] {
  return listCatalog(DOCUMENT_PARSER_CATALOG, models);
}

export function listSpeechModels(models: readonly DocumentParserModelLike[]): DocumentParserRow[] {
  return listCatalog(SPEECH_MODEL_CATALOG, models);
}

export function documentParserRouteId(entry: DocumentParserCatalogEntry): string {
  return `document-parser-${entry.id}`;
}

/** Overrides for the document parser runtime; without them the Python add-on's interpreter and the bundled tool are used. */
export const DOCUMENT_PARSER_PYTHON_ENV = "ORVLET_DOCUMENT_PARSER_PYTHON";
export const DOCUMENT_PARSER_TOOL_ENV = "ORVLET_DOCUMENT_PARSER_TOOL";
/** Main tells the Host where the bundled train-worker scripts live (resources/train-worker when packaged). */
export const TRAIN_WORKER_DIR_ENV = "ORVLET_TRAIN_WORKER_DIR";
export const DOCUMENT_PARSER_TOOL_FILE = "orvlet_mlx_vision.py";
export const SPEECH_TOOL_FILE = "orvlet_mlx_audio.py";

/** What a failed Hugging Face download means: a gated repository answers 401 or 403 until the licence is accepted and a token is given. */
export function classifyGatedDownload(output: string): { gated: boolean; status?: 401 | 403 } {
  const status = /\b(401|403)\b/u.exec(output)?.[1];
  const gated = /gated|restricted|must (?:have|accept)|access to model .* is restricted|authenticat|log ?in|GatedRepoError/iu.test(output) || status !== undefined;
  return gated ? { gated: true, ...(status ? { status: Number(status) as 401 | 403 } : {}) } : { gated: false };
}

/** Marks a gated-download job's error so the card shows the licence state (the card reads this prefix). */
export const GATED_JOB_ERROR_PREFIX = "GATED:";
