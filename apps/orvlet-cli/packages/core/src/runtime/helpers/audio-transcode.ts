// Audio formats a model input cannot carry directly (specs/orvlet-engine-audio-input.md, "Audio formats"):
// `input_audio` takes WAV and MP3, so M4A (AAC) and FLAC are converted to 16-bit WAV on this Mac with the
// system `afconvert` tool before they reach an audio-capable model. Where `afconvert` does not exist the
// caller keeps the local-path note, which names the formats that work.
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Extensions converted to WAV before they are sent as audio. */
export const TRANSCODABLE_AUDIO_EXTENSIONS = [".m4a", ".aac", ".flac"] as const;

export type AudioTranscoder = (input: { path: string; signal?: AbortSignal }) => Promise<Uint8Array | undefined>;

export function isTranscodableAudioPath(path: string): boolean {
  const lower = path.toLowerCase();
  return TRANSCODABLE_AUDIO_EXTENSIONS.some((extension) => lower.endsWith(extension));
}

function runAfconvert(args: string[], signal?: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    try {
      execFile("/usr/bin/afconvert", args, { timeout: 120_000, signal }, (error) => resolve(!error));
    } catch {
      resolve(false);
    }
  });
}

const systemTranscoder: AudioTranscoder = async ({ path, signal }) => {
  if (process.platform !== "darwin") return undefined;
  const dir = await mkdtemp(join(tmpdir(), "orvlet-audio-"));
  try {
    const output = join(dir, "out.wav");
    if (!(await runAfconvert(["-f", "WAVE", "-d", "LEI16", path, output], signal))) return undefined;
    return new Uint8Array(await readFile(output));
  } catch {
    return undefined;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

let transcoder: AudioTranscoder = systemTranscoder;

/** Tests replace the converter; pass undefined to restore the system one. */
export function setAudioTranscoderForTests(next: AudioTranscoder | undefined): void {
  transcoder = next ?? systemTranscoder;
}

/** WAV bytes for an audio file on disk, or undefined when it cannot be converted here. */
export function transcodeAudioFileToWav(path: string, signal?: AbortSignal): Promise<Uint8Array | undefined> {
  return transcoder({ path, signal });
}

/** WAV bytes for inline audio bytes of a convertible format (the extension picks the decoder). */
export async function transcodeAudioBytesToWav(bytes: Uint8Array, extension: string, signal?: AbortSignal): Promise<Uint8Array | undefined> {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-audio-in-"));
  try {
    const input = join(dir, `in${extension}`);
    await writeFile(input, bytes, { mode: 0o600 });
    return await transcoder({ path: input, signal });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
