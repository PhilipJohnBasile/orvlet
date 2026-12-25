// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { access, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { parseWav } from "@orvlet/shared/music-arrangement";
import { z } from "zod";

const FFMPEG_SEARCH_DIRS = ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"] as const;

export const audioExportControlsSchema = z
  .object({
    format: z.enum(["wav", "mp3"]).default("wav"),
    bpm: z.number().min(20).max(300).optional(),
    bitrateKbps: z.union([z.literal(128), z.literal(192), z.literal(256), z.literal(320)]).default(192),
    title: z.string().trim().max(200).optional(),
    artist: z.string().trim().max(200).optional(),
    genre: z.string().trim().max(120).optional(),
  })
  .strict();

export type AudioExportControls = z.input<typeof audioExportControlsSchema>;

export class AudioExportError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "AudioExportError";
  }
}

export async function findFfmpegExecutable(override?: string): Promise<string | null> {
  if (override) {
    try {
      await access(override, constants.X_OK);
      return override;
    } catch {
      return null;
    }
  }
  const pathDirs = (process.env.PATH ?? "").split(delimiter).filter(Boolean).map((d) => join(d, "ffmpeg"));
  const candidates = [...pathDirs, ...FFMPEG_SEARCH_DIRS.map((d) => join(d, "ffmpeg"))];
  for (const candidate of candidates) {
    try {
      await access(candidate, constants.X_OK);
      return candidate;
    } catch {
      // try next candidate
    }
  }
  return null;
}

function makeInfoSubchunk(tag: string, value: string): Uint8Array {
  const payload = Buffer.from(`${value}\0`, "utf8");
  const paddedLen = payload.byteLength + (payload.byteLength % 2);
  const out = Buffer.alloc(8 + paddedLen);
  out.write(tag.slice(0, 4), 0, "ascii");
  out.writeUInt32LE(payload.byteLength, 4);
  payload.copy(out, 8);
  return new Uint8Array(out);
}

/**
 * Embeds standard RIFF LIST/INFO metadata (`IBPM`, `INAM`, `IGNR`) after validating WAV structure
 * while keeping `parseWav` compatibility completely intact.
 */
export function applyWavTempoMetadata(
  wavBytes: Uint8Array,
  meta: { bpm?: number; title?: string; genre?: string },
): Uint8Array {
  parseWav(wavBytes);
  const subchunks: Uint8Array[] = [];
  if (meta.bpm !== undefined) subchunks.push(makeInfoSubchunk("IBPM", String(Math.round(meta.bpm * 100) / 100)));
  if (meta.title?.trim()) subchunks.push(makeInfoSubchunk("INAM", meta.title.trim()));
  if (meta.genre?.trim()) subchunks.push(makeInfoSubchunk("IGNR", meta.genre.trim()));
  if (subchunks.length === 0) return wavBytes;

  const listBodySize = 4 + subchunks.reduce((acc, c) => acc + c.byteLength, 0);
  const basePadded = wavBytes.byteLength + (wavBytes.byteLength % 2);
  const combined = Buffer.alloc(basePadded + 8 + listBodySize);
  Buffer.from(wavBytes.buffer, wavBytes.byteOffset, wavBytes.byteLength).copy(combined, 0);
  combined.write("LIST", basePadded, "ascii");
  combined.writeUInt32LE(listBodySize, basePadded + 4);
  combined.write("INFO", basePadded + 8, "ascii");

  let cursor = basePadded + 12;
  for (const sub of subchunks) {
    Buffer.from(sub.buffer, sub.byteOffset, sub.byteLength).copy(combined, cursor);
    cursor += sub.byteLength;
  }
  combined.writeUInt32LE(combined.byteLength - 8, 4);
  return new Uint8Array(combined);
}

function runFfmpeg(ffmpeg: string, args: readonly string[], signal?: AbortSignal): Promise<void> {
  return new Promise((resolvePromise, rejectPromise) => {
    if (signal?.aborted) {
      rejectPromise(new AudioExportError("cancelled", "Audio export cancelled."));
      return;
    }
    execFile(
      ffmpeg,
      [...args],
      {
        timeout: 120_000,
        maxBuffer: 4 * 1024 * 1024,
        ...(signal ? { signal } : {}),
      },
      (err, _stdout, stderr) => {
        if (err) {
          const tail = String(stderr || err.message).trim();
          const missingCodec = /Unknown encoder|Encoder .* not found/iu.test(tail);
          rejectPromise(
            new AudioExportError(
              missingCodec ? "mp3-encoder-unavailable" : "mp3-encode-failed",
              missingCodec
                ? `MP3 encoder (libmp3lame) is not available in ${ffmpeg}.`
                : `MP3 export via ffmpeg failed: ${tail || err.message}`,
            ),
          );
          return;
        }
        resolvePromise();
      },
    );
  });
}

export async function exportWavBytesToMp3(input: {
  wavBytes: Uint8Array;
  mp3Path: string;
  bpm?: number;
  title?: string;
  artist?: string;
  genre?: string;
  bitrateKbps?: 128 | 192 | 256 | 320;
  ffmpegPath?: string;
  signal?: AbortSignal;
}): Promise<{ mp3Path: string; sha256: string; bitrateKbps: number; bpm?: number }> {
  parseWav(input.wavBytes);
  const ffmpeg = await findFfmpegExecutable(input.ffmpegPath);
  if (!ffmpeg) {
    throw new AudioExportError("ffmpeg-unavailable", "MP3 export requires ffmpeg (with libmp3lame), which was not found.");
  }

  const work = await mkdtemp(join(tmpdir(), "orvlet-mp3-"));
  const wavTmp = join(work, "source.wav");
  const mp3Tmp = join(dirname(input.mp3Path), `.mp3.${process.pid}.tmp.mp3`);
  const bitrate = input.bitrateKbps ?? 192;
  try {
    await writeFile(wavTmp, input.wavBytes);
    const metaArgs: string[] = [];
    if (input.bpm !== undefined) {
      const bpmText = String(Math.round(input.bpm * 100) / 100);
      metaArgs.push("-metadata", `TBPM=${bpmText}`, "-metadata", `bpm=${bpmText}`);
    }
    if (input.title?.trim()) metaArgs.push("-metadata", `title=${input.title.trim()}`);
    if (input.artist?.trim()) metaArgs.push("-metadata", `artist=${input.artist.trim()}`);
    if (input.genre?.trim()) metaArgs.push("-metadata", `genre=${input.genre.trim()}`);

    await runFfmpeg(
      ffmpeg,
      [
        "-hide_banner",
        "-loglevel",
        "error",
        "-y",
        "-i",
        wavTmp,
        "-vn",
        "-c:a",
        "libmp3lame",
        "-b:a",
        `${bitrate}k`,
        "-id3v2_version",
        "3",
        ...metaArgs,
        mp3Tmp,
      ],
      input.signal,
    );

    await rename(mp3Tmp, input.mp3Path);
    const { readFile } = await import("node:fs/promises");
    const mp3Bytes = await readFile(input.mp3Path);
    if (mp3Bytes.byteLength === 0) {
      throw new AudioExportError("mp3-encode-failed", "ffmpeg produced an empty MP3 file.");
    }
    return {
      mp3Path: input.mp3Path,
      sha256: createHash("sha256").update(mp3Bytes).digest("hex"),
      bitrateKbps: bitrate,
      ...(input.bpm !== undefined ? { bpm: input.bpm } : {}),
    };
  } finally {
    await rm(mp3Tmp, { force: true }).catch(() => undefined);
    await rm(work, { recursive: true, force: true }).catch(() => undefined);
  }
}
