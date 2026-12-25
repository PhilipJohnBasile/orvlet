// The audio types a model input carries, without any runtime dependency (shared by attachments and Read).

/** The Orvlet Engine's `input_audio` upload limit. */
export const AUDIO_INPUT_MAX_BYTES = 24 * 1024 * 1024;

export type AudioInputMimeType = "audio/wav" | "audio/mpeg";

/** The provider-visible audio type of a path, or undefined for formats `input_audio` cannot carry. */
export function inferAudioMimeFromPath(path: string): AudioInputMimeType | undefined {
  const lower = path.toLowerCase();
  if (lower.endsWith(".wav") || lower.endsWith(".wave")) return "audio/wav";
  if (lower.endsWith(".mp3")) return "audio/mpeg";
  return undefined;
}
