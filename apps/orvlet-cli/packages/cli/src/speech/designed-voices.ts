// Designed voices (specs/local-speech-routes.md, "Designed voices (row 1636)"): a voice made from a
// text description by a local Qwen3-TTS VoiceDesign model, kept as a named local voice. Previews are
// samples the design route wrote; saving one keeps its clip (verified against the preview record) as
// the voice's reference for the Base model. Nothing here uploads, downloads or opens a microphone.
import { createHash, randomUUID } from "node:crypto";
import { chmod, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { frameCount, parseWav } from "@orvlet/shared/audio-edit";
import { SpeechCommandError } from "./profiles.js";

export const DESIGNED_VOICE_FORMAT = "orvlet.designed-voice";
export const VOICE_PREVIEW_FORMAT = "orvlet.designed-voice-preview";
export const MAX_DESCRIPTION_CHARS = 500;
export const MAX_PREVIEW_SAMPLES = 4;
const VOICE_ID = /^dv-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const PREVIEW_ID = /^pv-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
/** A designed voice's reference must suit the Base model (the same bounds as a voice profile clip). */
const MIN_SAMPLE_SECONDS = 2;
const MAX_SAMPLE_SECONDS = 30;

export interface DesignRouteRecord {
  route: "qwen3-tts-design";
  model: string;
  licence: string;
  weightsSha256: string;
  helperSha256: string;
}

export interface VoicePreviewSample {
  index: number;
  file: string;
  seed: number;
  sha256: string;
  seconds: number;
  sampleRate: number;
}

export interface VoicePreview {
  format: typeof VOICE_PREVIEW_FORMAT;
  version: 1;
  id: string;
  createdAt: string;
  description: string;
  /** The words every sample speaks; they become the saved voice's reference transcript. */
  text: string;
  design: DesignRouteRecord;
  samples: VoicePreviewSample[];
}

export interface DesignedVoice {
  format: typeof DESIGNED_VOICE_FORMAT;
  version: 1;
  id: string;
  name: string;
  createdAt: string;
  renamedAt?: string;
  /** A designed voice is synthetic: it was made from words, not from a person's recording. */
  origin: "designed";
  description: string;
  design: DesignRouteRecord & { seed: number; previewId: string };
  reference: {
    file: "voice.wav";
    sha256: string;
    bytes: number;
    sampleRate: number;
    seconds: number;
    transcript: string;
  };
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function designedVoicesRoot(dataRoot: string): string {
  return join(dataRoot, "designed-voices");
}

function previewsRoot(root: string): string {
  return join(root, "previews");
}

export function checkVoiceId(id: string): string {
  if (!VOICE_ID.test(id)) throw new SpeechCommandError(`Unknown designed voice "${id}".`, 1, "voice-missing");
  return id;
}

function checkPreviewId(id: string): string {
  if (!PREVIEW_ID.test(id)) throw new SpeechCommandError(`Unknown voice preview "${id}".`, 1, "preview-missing");
  return id;
}

export function checkDescription(text: string | undefined): string {
  const description = (text ?? "").replace(/\s+/gu, " ").trim();
  if (!description) throw new SpeechCommandError("--description is required: describe the voice in words (for example warm, low, slow).", 2);
  if ([...description].length > MAX_DESCRIPTION_CHARS) {
    throw new SpeechCommandError(`--description takes at most ${MAX_DESCRIPTION_CHARS} characters.`, 2);
  }
  if (/\p{Cc}/u.test(description)) throw new SpeechCommandError("--description must be plain text.", 2);
  return description;
}

export function checkVoiceName(text: string | undefined): string {
  const name = (text ?? "").trim();
  if (!name || [...name].length > 80 || /\p{Cc}/u.test(name)) throw new SpeechCommandError("--name takes one line of at most 80 characters.", 2);
  return name;
}

/** A private staging folder for a new preview; `commitPreview` publishes it. */
export async function stagePreview(root: string): Promise<{ id: string; dir: string }> {
  const parent = previewsRoot(root);
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const id = `pv-${randomUUID()}`;
  const dir = join(parent, `.${id}.staging`);
  await mkdir(dir, { mode: 0o700 });
  return { id, dir };
}

/** Writes the preview record into its staging folder and renames it into place. */
export async function commitPreview(root: string, stagingDir: string, preview: VoicePreview): Promise<void> {
  await writeFile(join(stagingDir, "preview.json"), `${JSON.stringify(preview, null, 2)}\n`, { mode: 0o600 });
  const target = join(previewsRoot(root), preview.id);
  await rename(stagingDir, target);
  await chmod(target, 0o700);
}

/** Reads a written sample and describes it for the preview record. */
export async function describeSample(path: string, index: number, seed: number): Promise<VoicePreviewSample> {
  const bytes = await readFile(path);
  const audio = parseWav(bytes);
  return {
    index,
    file: `sample-${index}.wav`,
    seed,
    sha256: sha256(bytes),
    seconds: Number((frameCount(audio) / audio.sampleRate).toFixed(3)),
    sampleRate: audio.sampleRate,
  };
}

async function loadPreview(root: string, id: string): Promise<{ preview: VoicePreview; dir: string }> {
  const dir = join(previewsRoot(root), checkPreviewId(id));
  const text = await readFile(join(dir, "preview.json"), "utf8").catch(() => null);
  if (text === null) throw new SpeechCommandError(`Unknown voice preview "${id}".`, 1, "preview-missing");
  const preview = JSON.parse(text) as VoicePreview;
  if (preview.format !== VOICE_PREVIEW_FORMAT || preview.id !== id) throw new SpeechCommandError(`Voice preview "${id}" is damaged.`, 1, "preview-missing");
  return { preview, dir };
}

export async function listPreviews(root: string): Promise<VoicePreview[]> {
  const entries = await readdir(previewsRoot(root), { withFileTypes: true }).catch(() => []);
  const previews: VoicePreview[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !PREVIEW_ID.test(entry.name)) continue;
    try {
      previews.push((await loadPreview(root, entry.name)).preview);
    } catch {
      // A damaged preview is skipped; discard removes it.
    }
  }
  return previews.sort((left, right) => left.createdAt.localeCompare(right.createdAt));
}

/** Removes a preview folder and its samples. */
export async function discardPreview(root: string, id: string): Promise<void> {
  const dir = join(previewsRoot(root), checkPreviewId(id));
  if (!(await stat(dir).catch(() => null))?.isDirectory()) throw new SpeechCommandError(`Unknown voice preview "${id}".`, 1, "preview-missing");
  await rm(dir, { recursive: true, force: true });
}

/**
 * Keeps one preview sample as a named voice. The sample must still match the SHA-256 the design
 * route recorded, so only audio the design model made becomes a designed voice. The preview is
 * removed once the voice is in place.
 */
export async function saveDesignedVoice(input: {
  root: string;
  previewId: string;
  sample: number;
  name: string;
  now?: () => Date;
}): Promise<DesignedVoice> {
  const name = checkVoiceName(input.name);
  const { preview, dir } = await loadPreview(input.root, input.previewId);
  const sample = preview.samples.find((candidate) => candidate.index === input.sample);
  if (!sample) throw new SpeechCommandError(`Preview ${preview.id} has samples ${preview.samples.map((s) => s.index).join(", ")}; --sample ${input.sample} is not one.`, 2);
  const bytes = await readFile(join(dir, sample.file)).catch(() => null);
  if (!bytes || sha256(bytes) !== sample.sha256) {
    throw new SpeechCommandError(`Sample ${sample.index} of preview ${preview.id} is missing or changed; design the voice again.`, 1, "preview-changed");
  }
  if (sample.seconds < MIN_SAMPLE_SECONDS || sample.seconds > MAX_SAMPLE_SECONDS) {
    throw new SpeechCommandError(
      `Sample ${sample.index} is ${sample.seconds.toFixed(2)} s; a designed voice needs a ${MIN_SAMPLE_SECONDS}–${MAX_SAMPLE_SECONDS} s sample. Design it again with a longer or shorter --text.`,
      1,
      "sample-length",
    );
  }
  const id = `dv-${randomUUID()}`;
  const created = (input.now ?? (() => new Date()))().toISOString();
  const voice: DesignedVoice = {
    format: DESIGNED_VOICE_FORMAT,
    version: 1,
    id,
    name,
    createdAt: created,
    origin: "designed",
    description: preview.description,
    design: { ...preview.design, seed: sample.seed, previewId: preview.id },
    reference: {
      file: "voice.wav",
      sha256: sample.sha256,
      bytes: bytes.length,
      sampleRate: sample.sampleRate,
      seconds: sample.seconds,
      transcript: preview.text,
    },
  };
  const staging = join(input.root, `.${id}.staging`);
  await mkdir(staging, { mode: 0o700 });
  try {
    await writeFile(join(staging, "voice.wav"), bytes, { mode: 0o600 });
    await writeFile(join(staging, "voice.json"), `${JSON.stringify(voice, null, 2)}\n`, { mode: 0o600 });
    await rename(staging, join(input.root, id));
    await chmod(join(input.root, id), 0o700);
  } catch (error) {
    await rm(staging, { recursive: true, force: true });
    throw error;
  }
  await rm(dir, { recursive: true, force: true });
  return voice;
}

/** A designed voice and the path of its verified clip; a changed clip is refused. */
export async function loadDesignedVoice(root: string, id: string): Promise<{ voice: DesignedVoice; referencePath: string }> {
  const dir = join(root, checkVoiceId(id));
  const text = await readFile(join(dir, "voice.json"), "utf8").catch(() => null);
  if (text === null) throw new SpeechCommandError(`Unknown designed voice "${id}".`, 1, "voice-missing");
  const voice = JSON.parse(text) as DesignedVoice;
  if (voice.format !== DESIGNED_VOICE_FORMAT || voice.id !== id || voice.origin !== "designed") {
    throw new SpeechCommandError(`Designed voice "${id}" is damaged.`, 1, "voice-missing");
  }
  const referencePath = join(dir, "voice.wav");
  const bytes = await readFile(referencePath).catch(() => null);
  if (!bytes || sha256(bytes) !== voice.reference.sha256) {
    throw new SpeechCommandError(`The clip of designed voice "${id}" is missing or changed; design it again.`, 1, "reference-changed");
  }
  return { voice, referencePath };
}

export async function listDesignedVoices(root: string): Promise<DesignedVoice[]> {
  const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
  const voices: DesignedVoice[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !VOICE_ID.test(entry.name)) continue;
    const text = await readFile(join(root, entry.name, "voice.json"), "utf8").catch(() => null);
    if (!text) continue;
    try {
      const voice = JSON.parse(text) as DesignedVoice;
      if (voice.format === DESIGNED_VOICE_FORMAT && voice.id === entry.name) voices.push(voice);
    } catch {
      // A damaged voice is skipped; delete removes it.
    }
  }
  return voices.sort((left, right) => left.createdAt.localeCompare(right.createdAt));
}

export async function renameDesignedVoice(root: string, id: string, name: string, now: () => Date = () => new Date()): Promise<DesignedVoice> {
  const next = checkVoiceName(name);
  const { voice } = await loadDesignedVoice(root, id);
  const renamed: DesignedVoice = { ...voice, name: next, renamedAt: now().toISOString() };
  const file = join(root, id, "voice.json");
  await writeFile(`${file}.part`, `${JSON.stringify(renamed, null, 2)}\n`, { mode: 0o600 });
  await rename(`${file}.part`, file);
  return renamed;
}

/** Removes the voice folder, clip included. */
export async function deleteDesignedVoice(root: string, id: string): Promise<void> {
  const dir = join(root, checkVoiceId(id));
  if (!(await stat(dir).catch(() => null))?.isDirectory()) throw new SpeechCommandError(`Unknown designed voice "${id}".`, 1, "voice-missing");
  await rm(dir, { recursive: true, force: true });
}
