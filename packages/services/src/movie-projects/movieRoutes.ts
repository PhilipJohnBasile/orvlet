// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Generator routes for movie shots (specs/movie-projects.md, "Generator routes"). The procedural
// slate is a local stand-in that is not a generative model and says so; the engine-stills route
// uses the image model chosen for the Orvlet Engine (a real local generative model).
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MovieRouteInfo } from "@orvlet/shared/movie-project-timeline";
import type { OrvletEngineImageRequest, OrvletEngineImageResult } from "../model-provider/orvletEngineMediaTypes.js";
import { locateMovieTools, run, throwIfCancelled, type MovieTools } from "./movieMedia.js";

export interface MovieShotRequest {
  prompt: string;
  durationSeconds: number;
  width: number;
  height: number;
  fps: number;
  seed: number;
  /** Absolute paths of image references attached to the shot, in order. */
  referenceImages: string[];
  /** Absolute output path with an `.mp4` extension. */
  outPath: string;
  /** Aborted when the user cancels; a route stops its work and throws `MovieCancelledError`. */
  signal?: AbortSignal;
  /** A windowed route (specs/video-long-windows.md): the exact frame count of this run. */
  frames?: number;
  /** The previous window's MP4, whose last `conditionFrames` frames condition this run's start. */
  conditionVideo?: string;
  conditionFrames?: number;
  /** The tool's `ORVLET_PROGRESS <step> <steps>` stderr lines. */
  onProgress?: (step: number, steps: number) => void;
}

export interface MovieRoute {
  info: Omit<MovieRouteInfo, "available" | "reason">;
  /**
   * A command route that declares a window (`window` and `traits.frameConditioning`): a longer clip
   * is made as overlapping windows of at most `frames` frames (specs/video-long-windows.md).
   */
  window?: { frames: number; step: number; maxOverlapFrames: number };
  available(): Promise<{ ok: true } | { ok: false; reason: string }>;
  generate(request: MovieShotRequest): Promise<void>;
}

export const PROCEDURAL_SLATE_ID = "procedural-slate";

export function createProceduralSlateRoute(getTools: () => Promise<MovieTools> = locateMovieTools): MovieRoute {
  return {
    info: {
      id: PROCEDURAL_SLATE_ID,
      label: "Procedural slate (local ffmpeg)",
      kind: "local",
      maxClipSeconds: 6,
      note: "A deterministic synthetic clip made by ffmpeg from the prompt and seed. It is a stand-in for a video model, not a generative model.",
      traits: { videoModel: false, referenceImages: false, audio: false },
    },
    async available() {
      try {
        await getTools();
        return { ok: true };
      } catch (error) {
        return { ok: false, reason: error instanceof Error ? error.message : String(error) };
      }
    },
    async generate(request) {
      const tools = await getTools();
      const digest = createHash("sha256").update(`${request.prompt}\u0000${request.seed}`).digest();
      const colour = [digest[0]!, digest[1]!, digest[2]!].map((byte) => byte.toString(16).padStart(2, "0")).join("");
      const tone = 220 + (digest[3]! % 440);
      const seconds = request.durationSeconds.toFixed(3);
      const image = request.referenceImages[0];
      const args = [
        "-hide_banner", "-loglevel", "error", "-y",
        "-f", "lavfi", "-i", `color=c=0x${colour}:s=${request.width}x${request.height}:r=${request.fps}:d=${seconds}`,
        "-f", "lavfi", "-i", `sine=frequency=${tone}:sample_rate=48000:duration=${seconds}`,
        ...(image ? ["-i", image] : []),
        ...(image
          ? [
              "-filter_complex",
              `[2:v]scale=${Math.max(16, Math.floor(request.width / 3 / 2) * 2)}:-2[ref];[0:v][ref]overlay=(W-w)/2:(H-h)/2,format=yuv420p[v]`,
              "-map", "[v]",
            ]
          : ["-vf", "format=yuv420p", "-map", "0:v"]),
        "-map", "1:a",
        "-t", seconds,
        "-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-pix_fmt", "yuv420p",
        "-c:a", "aac", "-b:a", "96k", "-ar", "48000", "-ac", "2",
        "-map_metadata", "-1", "-fflags", "+bitexact", "-flags:v", "+bitexact", "-flags:a", "+bitexact",
        "-threads", "1", request.outPath,
      ];
      try {
        await run(tools.ffmpeg, args, { timeoutMs: 120_000, ...(request.signal ? { signal: request.signal } : {}) });
      } catch (error) {
        await rm(request.outPath, { force: true });
        throw error;
      }
    },
  };
}

export const ENGINE_STILLS_ID = "engine-image-stills";

/** The slice of the Orvlet Engine media client this route needs. */
export interface MovieImageEngine {
  imageModel(options?: { signal?: AbortSignal }): Promise<string | null>;
  generateImage(request: OrvletEngineImageRequest): Promise<OrvletEngineImageResult>;
}

/** Engine image sizes are multiples of 16 between 256 and 2048; keep stills small, the clip is scaled up. */
export function engineStillSize(width: number, height: number): { width: number; height: number } {
  const longest = 512;
  const scale = longest / Math.max(width, height);
  const snap = (value: number) => Math.min(2048, Math.max(256, Math.round((value * scale) / 16) * 16));
  return { width: snap(width), height: snap(height) };
}

/**
 * Local generative route: the chosen engine image model paints up to four stills for the shot
 * (seeds seed, seed+1, ...) and ffmpeg gives each a slow, deterministic push-in. The model makes
 * images, not motion, and does not take the shot's reference images (the engine edits only with
 * families that support it); it says so in its note.
 */
export function createEngineStillsRoute(
  engine: MovieImageEngine,
  getTools: () => Promise<MovieTools> = locateMovieTools,
  options: { steps?: number } = {},
): MovieRoute {
  return {
    info: {
      id: ENGINE_STILLS_ID,
      label: "Local image model stills (Orvlet Engine)",
      kind: "local",
      maxClipSeconds: 8,
      note: "The image model chosen for the Orvlet Engine paints one still per two seconds (at most four); ffmpeg adds a slow push-in. It is image generation with camera motion, not a video model: no object motion, no audio, and reference images do not condition it.",
      traits: { videoModel: false, referenceImages: false, audio: false },
    },
    async available() {
      try {
        await getTools();
        const model = await engine.imageModel();
        return model
          ? { ok: true }
          : { ok: false, reason: "No image model is chosen. Choose one in Settings, Model library, Use for images." };
      } catch (error) {
        return { ok: false, reason: error instanceof Error ? error.message : String(error) };
      }
    },
    async generate(request) {
      throwIfCancelled(request.signal);
      const tools = await getTools();
      const count = Math.min(4, Math.max(1, Math.ceil(request.durationSeconds / 2)));
      const size = engineStillSize(request.width, request.height);
      const result = await engine.generateImage({
        prompt: request.prompt,
        size: `${size.width}x${size.height}`,
        seed: request.seed,
        count,
        responseFormat: "b64_json",
        ...(request.signal ? { signal: request.signal } : {}),
        ...(options.steps ? { steps: options.steps } : {}),
      });
      const pngs = result.images.map((image) => image.png).filter((png): png is Uint8Array => !!png && png.length > 0);
      if (pngs.length !== count) throw new Error(`The image model returned ${pngs.length} of ${count} stills.`);
      throwIfCancelled(request.signal);
      const dir = await mkdtemp(join(tmpdir(), "orvlet-movie-stills-"));
      try {
        const files: string[] = [];
        for (const [index, png] of pngs.entries()) {
          const file = join(dir, `still-${index}.png`);
          await writeFile(file, png);
          files.push(file);
        }
        const frames = Math.max(1, Math.round((request.durationSeconds / count) * request.fps));
        const filters = files.map(
          (_file, index) =>
            `[${index}:v]scale=${request.width * 2}:${request.height * 2},setsar=1,` +
            `zoompan=z='1+0.1*on/${frames}':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=${frames}:s=${request.width}x${request.height}:fps=${request.fps},format=yuv420p[v${index}]`,
        );
        const join_ = files.map((_file, index) => `[v${index}]`).join("");
        const graph = `${filters.join(";")};${join_}concat=n=${files.length}:v=1:a=0[v]`;
        await run(
          tools.ffmpeg,
          [
            "-hide_banner", "-loglevel", "error", "-y",
            ...files.flatMap((file) => ["-loop", "1", "-framerate", String(request.fps), "-t", "1", "-i", file]),
            "-filter_complex", graph, "-map", "[v]",
            "-t", request.durationSeconds.toFixed(3),
            "-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-pix_fmt", "yuv420p",
            "-map_metadata", "-1", "-fflags", "+bitexact", "-flags:v", "+bitexact", "-threads", "1", request.outPath,
          ],
          { timeoutMs: 300_000, ...(request.signal ? { signal: request.signal } : {}) },
        );
      } catch (error) {
        // ffmpeg may have left a truncated file when a still was corrupt; none may remain at outPath.
        await rm(request.outPath, { force: true });
        throw error;
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  };
}

export function defaultMovieRoutes(): MovieRoute[] {
  return [createProceduralSlateRoute()];
}
