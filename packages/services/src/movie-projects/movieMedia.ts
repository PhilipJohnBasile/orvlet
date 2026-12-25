// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Local ffmpeg/ffprobe access for movie projects (specs/movie-projects.md). Orvlet does not bundle
// ffmpeg: a missing executable is a setup error that names it and affects nothing else.
import { execFile } from "node:child_process";
import { createReadStream } from "node:fs";
import { createHash } from "node:crypto";
import { access, constants } from "node:fs/promises";
import { delimiter, join } from "node:path";
import type { MovieProbe } from "@orvlet/shared/movie-project";

const SEARCH_DIRS = ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"];

/** Finds a user-installed tool (`override`, `PATH`, Homebrew, /usr/local/bin, /usr/bin); null when absent. */
export async function findExecutable(name: string, override?: string): Promise<string | null> {
  const candidates = [
    ...(override ? [override] : []),
    ...(process.env.PATH ?? "").split(delimiter).filter(Boolean).map((dir) => join(dir, name)),
    ...SEARCH_DIRS.map((dir) => join(dir, name)),
  ];
  for (const candidate of candidates) {
    try {
      await access(candidate, constants.X_OK);
      return candidate;
    } catch {
      // try the next
    }
  }
  return null;
}

export interface MovieTools {
  ffmpeg: string;
  ffprobe: string;
}

export async function locateMovieTools(): Promise<MovieTools> {
  const ffmpeg = await findExecutable("ffmpeg", process.env.ORVLET_FFMPEG);
  if (!ffmpeg) throw new Error("Movie projects need the ffmpeg executable, which was not found on this Mac.");
  const ffprobe = await findExecutable("ffprobe", process.env.ORVLET_FFPROBE);
  if (!ffprobe) throw new Error("Movie projects need the ffprobe executable, which was not found on this Mac.");
  return { ffmpeg, ffprobe };
}

export interface RunResult {
  stdout: string;
  stderr: string;
}

/** The user cancelled a generation or export; nothing was stored. */
export class MovieCancelledError extends Error {
  constructor(message = "Cancelled.") {
    super(message);
    this.name = "MovieCancelledError";
  }
}

export function throwIfCancelled(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new MovieCancelledError();
}

export function run(
  file: string,
  args: readonly string[],
  options: { timeoutMs: number; cwd?: string; signal?: AbortSignal },
): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    if (options.signal?.aborted) {
      reject(new MovieCancelledError());
      return;
    }
    execFile(
      file,
      [...args],
      {
        timeout: options.timeoutMs,
        cwd: options.cwd,
        maxBuffer: 16 * 1024 * 1024,
        encoding: "utf8",
        ...(options.signal ? { signal: options.signal } : {}),
      },
      (error, stdout, stderr) => {
        if (error) {
          if (options.signal?.aborted) {
            reject(new MovieCancelledError());
            return;
          }
          const tail = String(stderr || error.message).trim().split("\n").slice(-4).join(" ").slice(0, 600);
          reject(new Error(tail || "The command failed."));
          return;
        }
        resolve({ stdout, stderr });
      },
    );
  });
}

export async function ffmpegVersion(tools: MovieTools): Promise<string> {
  const { stdout } = await run(tools.ffmpeg, ["-hide_banner", "-version"], { timeoutMs: 20_000 });
  return stdout.split("\n")[0]?.trim() ?? "ffmpeg";
}

function parseRate(value: string | undefined): number {
  if (!value) return 0;
  const [numerator, denominator] = value.split("/").map(Number);
  if (!Number.isFinite(numerator)) return 0;
  return denominator ? numerator! / denominator : numerator!;
}

export interface MediaInfo extends MovieProbe {
  hasVideo: boolean;
  hasSubtitles: boolean;
  formatSeconds: number;
}

/** Probes any media file; `hasVideo` is false for audio-only files. Throws when unreadable. */
export async function probeMedia(tools: MovieTools, file: string): Promise<MediaInfo> {
  const { stdout } = await run(
    tools.ffprobe,
    ["-v", "error", "-print_format", "json", "-show_streams", "-show_format", file],
    { timeoutMs: 60_000 },
  );
  let parsed: { streams?: Array<Record<string, string | number>>; format?: Record<string, string> };
  try {
    parsed = JSON.parse(stdout);
  } catch {
    throw new Error("That file is not media ffprobe can read.");
  }
  const streams = parsed.streams ?? [];
  const video = streams.find((stream) => stream.codec_type === "video" && stream.disposition_attached_pic !== 1);
  const audio = streams.find((stream) => stream.codec_type === "audio");
  const format = Number(parsed.format?.duration ?? 0);
  const streamSeconds = Number(video?.duration ?? audio?.duration ?? 0);
  const durationSeconds = Number.isFinite(format) && format > 0 ? format : streamSeconds;
  const fps = parseRate(String(video?.avg_frame_rate ?? "")) || parseRate(String(video?.r_frame_rate ?? ""));
  return {
    hasVideo: Boolean(video),
    hasSubtitles: streams.some((stream) => stream.codec_type === "subtitle"),
    width: Number(video?.width ?? 0) || 1,
    height: Number(video?.height ?? 0) || 1,
    fps: fps || 1,
    durationSeconds: Number.isFinite(durationSeconds) ? durationSeconds : 0,
    hasAudio: Boolean(audio),
    formatSeconds: Number.isFinite(format) ? format : 0,
  };
}

export function sha256OfFile(path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    const stream = createReadStream(path);
    stream.on("error", reject);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}
