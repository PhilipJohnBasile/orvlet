// `/align-transcript` (specs/local-transcript-alignment.md, "Desktop entry point"): Main picks a
// recording, its transcript and an output file with the user, aligns them with the Orvlet Engine on
// this Mac and writes the word timings only to the chosen file. Paths, audio and transcript stay here.
import { basename, extname } from "node:path";
import {
  TRANSCRIPT_ALIGNMENT_OUTPUT_FORMATS,
  type TranscriptAlignmentFileResult,
  type TranscriptAlignmentOutputFormat,
} from "@orvlet/shared";
import type {
  OrvletEngineTranscriptAlignmentRequest,
  OrvletEngineTranscriptAlignmentResponse,
} from "@orvlet/services/node";
import { MEETING_AUDIO_EXTENSIONS, MEETING_AUDIO_MAX_BYTES } from "./meetingNotes.js";

export const TRANSCRIPT_FILE_EXTENSIONS = ["txt", "md"] as const;
export const TRANSCRIPT_FILE_MAX_BYTES = 65_536;
export const TRANSCRIPT_ALIGNMENT_BUSY_MESSAGE = "A transcript alignment is already running.";

export interface TranscriptAlignmentFilePorts {
  /** The macOS open panel for the recording; null when cancelled. */
  pickAudio(): Promise<string | null>;
  /** The macOS open panel for the transcript; null when cancelled. */
  pickTranscript(audioPath: string): Promise<string | null>;
  /** The macOS save panel proposing `defaultName` next to the recording; null when cancelled. */
  pickOutput(audioPath: string, defaultName: string): Promise<string | null>;
  size(path: string): Promise<number>;
  readFile(path: string): Promise<Uint8Array>;
  writeFile(path: string, text: string): Promise<void>;
  align(request: OrvletEngineTranscriptAlignmentRequest): Promise<OrvletEngineTranscriptAlignmentResponse>;
  /** The Voice language setting; "system" sends none. */
  language(): Promise<string>;
  /** The Whisper checkpoint folder when Voice uses local Whisper; absent aligns with Apple speech. */
  whisperModelPath?(): Promise<string | undefined>;
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

function outputFormat(path: string): TranscriptAlignmentOutputFormat | null {
  const extension = extname(path).slice(1).toLowerCase();
  return (TRANSCRIPT_ALIGNMENT_OUTPUT_FORMATS as readonly string[]).includes(extension)
    ? (extension as TranscriptAlignmentOutputFormat)
    : null;
}

/** Words as the native contract groups them: standalone punctuation joins its neighbor. */
function wordCount(text: string): number {
  return text.split(/\p{White_Space}+/u).filter((part) => /[\p{L}\p{N}]/u.test(part.normalize("NFD"))).length;
}

export function createTranscriptAlignmentFile(ports: TranscriptAlignmentFilePorts) {
  let running = false;

  const run = async (): Promise<TranscriptAlignmentFileResult> => {
    const audioPath = await ports.pickAudio();
    if (!audioPath) return { ok: false, cancelled: true };
    const audioName = basename(audioPath);
    const audioExtension = extname(audioPath).slice(1).toLowerCase();
    if (!(MEETING_AUDIO_EXTENSIONS as readonly string[]).includes(audioExtension)) {
      return { ok: false, message: "Choose a WAV, MP3, M4A, AIFF, FLAC or CAF recording." };
    }
    const audioSize = await ports.size(audioPath);
    if (audioSize > MEETING_AUDIO_MAX_BYTES) {
      return { ok: false, message: "The recording is larger than 25 MiB; export it at a lower bitrate or split it." };
    }
    if (audioSize === 0) return { ok: false, message: "The recording is empty." };

    const transcriptPath = await ports.pickTranscript(audioPath);
    if (!transcriptPath) return { ok: false, cancelled: true };
    if (!(TRANSCRIPT_FILE_EXTENSIONS as readonly string[]).includes(extname(transcriptPath).slice(1).toLowerCase())) {
      return { ok: false, message: "Choose the transcript as a .txt or .md file." };
    }
    if ((await ports.size(transcriptPath)) > TRANSCRIPT_FILE_MAX_BYTES) {
      return { ok: false, message: "The transcript must be UTF-8 text of at most 64 KiB." };
    }
    let transcript: string;
    try {
      transcript = new TextDecoder("utf-8", { fatal: true }).decode(await ports.readFile(transcriptPath));
    } catch {
      return { ok: false, message: "The transcript must be UTF-8 text of at most 64 KiB." };
    }
    if (!transcript.trim()) return { ok: false, message: "The transcript is empty." };

    const stem = audioName.replace(/\.[^.]+$/u, "") || "Recording";
    const outputPath = await ports.pickOutput(audioPath, `${stem}.srt`);
    if (!outputPath) return { ok: false, cancelled: true };
    const format = outputFormat(outputPath);
    if (!format) return { ok: false, message: "Save the timings as .srt, .vtt, .tsv or .json." };

    const language = await ports.language();
    const whisperModelPath = await ports.whisperModelPath?.();
    let response: OrvletEngineTranscriptAlignmentResponse;
    try {
      response = await ports.align({
        audio: await ports.readFile(audioPath),
        fileName: audioName,
        transcript,
        responseFormat: format,
        ...(language && language !== "system" ? { language } : {}),
        ...(whisperModelPath ? { whisperModelPath } : {}),
      });
    } catch (error) {
      const hint = format === "json" ? "" : " Save as .json to see which words did not match.";
      return { ok: false, message: `The transcript could not be aligned: ${errorText(error)}${hint}` };
    }
    if (response.format !== format) {
      return { ok: false, message: "The transcript could not be aligned: the Orvlet Engine answered in another format." };
    }

    let text: string;
    let words: number;
    let matchedWords: number;
    if (response.format === "json") {
      const alignment = response.alignment;
      words = alignment.words.length;
      matchedWords = alignment.words.filter((word) => word.start !== null).length;
      text = `${JSON.stringify(
        {
          model: alignment.model,
          text: alignment.text,
          duration: alignment.durationSeconds,
          language: alignment.language,
          words: alignment.words,
          mismatches: {
            unmatched_transcript_words: alignment.mismatches.unmatchedTranscriptWords,
            extra_recognized_words: alignment.mismatches.extraRecognizedWords,
          },
        },
        null,
        2,
      )}\n`;
    } else {
      // The adapter validated one cue or row per supplied word, so every word matched.
      text = response.text;
      words = wordCount(transcript);
      matchedWords = words;
    }
    try {
      await ports.writeFile(outputPath, text);
    } catch (error) {
      return { ok: false, message: `The timings could not be saved: ${errorText(error)}` };
    }
    return { ok: true, outputName: basename(outputPath), format, words, matchedWords };
  };

  return {
    /** Runs one flow. A second request while one runs (from any window) shows no panel. */
    async align(): Promise<TranscriptAlignmentFileResult> {
      if (running) return { ok: false, message: TRANSCRIPT_ALIGNMENT_BUSY_MESSAGE };
      running = true;
      try {
        return await run();
      } catch (error) {
        return { ok: false, message: `The transcript could not be aligned: ${errorText(error)}` };
      } finally {
        running = false;
      }
    },
  };
}
