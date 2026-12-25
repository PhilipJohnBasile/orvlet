/**
 * Media intake for timed captions (specs/timed-translated-captions.md, "Media intake", row 1492):
 * a PCM WAV file is read as is; a video container (or any other audio format) is converted to
 * 16 kHz mono 16-bit PCM WAV by the user's own ffmpeg, else by macOS afconvert (Core Audio).
 * Orvlet bundles neither tool and downloads nothing. The conversion runs in a private temporary
 * folder that is always removed, is bounded in time and stops on cancellation.
 */
import { access, constants, mkdtemp, open, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { findExecutable, MovieCancelledError, run, sha256OfFile } from "../movie-projects/movieMedia.js";
import { TimedCaptionsError } from "./timedCaptionsService.js";

export const CAPTION_INTAKE_TIMEOUT_MS = 10 * 60_000;
/** The largest media file intake reads (a few hours of compressed video). */
export const CAPTION_INTAKE_MAX_BYTES = 4 * 1024 * 1024 * 1024;
const AFCONVERT = "/usr/bin/afconvert";

export type CaptionIntakePath = "wav" | "ffmpeg" | "afconvert";

export interface CaptionMedia {
  readonly fileName: string;
  readonly wav: Uint8Array;
  readonly intake: CaptionIntakePath;
  readonly original: { readonly fileName: string; readonly bytes: number; readonly sha256: string };
}

export interface CaptionIntakeTools {
  /** Absolute ffmpeg path, or null when the user has none. */
  ffmpeg: string | null;
  /** Absolute afconvert path, or null (not macOS). */
  afconvert: string | null;
}

/** The tools on this machine: ffmpeg as movie projects find it, and macOS afconvert. */
export async function locateCaptionIntakeTools(): Promise<CaptionIntakeTools> {
  const ffmpeg = await findExecutable("ffmpeg", process.env.ORVLET_FFMPEG);
  let afconvert: string | null = null;
  if (process.platform === "darwin") {
    try {
      await access(AFCONVERT, constants.X_OK);
      afconvert = AFCONVERT;
    } catch {
      afconvert = null;
    }
  }
  return { ffmpeg, afconvert };
}

function isWav(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 12 &&
    String.fromCharCode(bytes[0]!, bytes[1]!, bytes[2]!, bytes[3]!) === "RIFF" &&
    String.fromCharCode(bytes[8]!, bytes[9]!, bytes[10]!, bytes[11]!) === "WAVE"
  );
}

async function readHeader(path: string): Promise<Uint8Array> {
  const handle = await open(path, "r");
  try {
    const header = new Uint8Array(12);
    const { bytesRead } = await handle.read(header, 0, 12, 0);
    return header.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

/**
 * Reads `path` as caption media. A WAV is returned unchanged (the pipeline still checks it is PCM);
 * anything else is converted with ffmpeg first, afconvert second, and refused when neither can.
 */
export async function prepareCaptionMedia(
  path: string,
  options: { tools?: CaptionIntakeTools; signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<CaptionMedia> {
  const info = await stat(path).catch(() => null);
  if (!info?.isFile()) throw new TimedCaptionsError("invalid_media", `The media file ${path} does not exist.`);
  if (info.size > CAPTION_INTAKE_MAX_BYTES) throw new TimedCaptionsError("invalid_media", "The media file is larger than 4 GB.");
  // A video is hashed as a stream; only a WAV is read whole.
  const original = { fileName: basename(path), bytes: info.size, sha256: await sha256OfFile(path) };
  if (isWav(await readHeader(path))) {
    return { fileName: original.fileName, wav: new Uint8Array(await readFile(path)), intake: "wav", original };
  }

  const tools = options.tools ?? (await locateCaptionIntakeTools());
  if (!tools.ffmpeg && !tools.afconvert) {
    throw new TimedCaptionsError(
      "invalid_media",
      "This file is not a WAV file, and neither ffmpeg nor macOS afconvert is available to extract its audio.",
    );
  }
  const directory = await mkdtemp(join(tmpdir(), "orvlet-captions-"));
  const output = join(directory, "audio.wav");
  const timeoutMs = options.timeoutMs ?? CAPTION_INTAKE_TIMEOUT_MS;
  const failures: string[] = [];
  try {
    const attempts: Array<{ intake: CaptionIntakePath; file: string; args: string[] }> = [];
    if (tools.ffmpeg) {
      attempts.push({
        intake: "ffmpeg",
        file: tools.ffmpeg,
        args: ["-hide_banner", "-nostdin", "-loglevel", "error", "-y", "-i", path, "-vn", "-map", "0:a:0", "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le", "-f", "wav", output],
      });
    }
    if (tools.afconvert) {
      attempts.push({ intake: "afconvert", file: tools.afconvert, args: ["-f", "WAVE", "-d", "LEI16@16000", "-c", "1", path, output] });
    }
    for (const attempt of attempts) {
      await rm(output, { force: true });
      try {
        await run(attempt.file, attempt.args, { timeoutMs, ...(options.signal ? { signal: options.signal } : {}) });
        const wav = new Uint8Array(await readFile(output));
        if (!isWav(wav)) throw new Error("The converted audio is not a WAV file.");
        return { fileName: `${original.fileName}.wav`, wav, intake: attempt.intake, original };
      } catch (error) {
        if (error instanceof MovieCancelledError || options.signal?.aborted) {
          throw new DOMException("Caption production cancelled.", "AbortError");
        }
        failures.push(`${attempt.intake}: ${error instanceof Error ? error.message : String(error)}`.slice(0, 300));
      }
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
  throw new TimedCaptionsError("invalid_media", `The audio of ${original.fileName} could not be extracted (${failures.join("; ")}).`);
}
