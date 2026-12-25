// FFmpeg last-frame extraction, local synthetic storyboard route, final clip join, and optional
// local Orvlet Engine chat planner (specs/video-storyboards-row2643.md).
import { createHash, randomBytes } from "node:crypto";
import { mkdir, rename, rm, stat } from "node:fs/promises";
import { dirname } from "node:path";
import { z } from "zod";
import {
  isOrvletEngineBaseUrl,
  LOCAL_SYNTHETIC_STORYBOARD_ROUTE_ID,
  VIDEO_STORYBOARD_MAX_TOTAL_SECONDS,
  type OrvletEngineEndpoint,
} from "@orvlet/shared";
import {
  locateMovieTools,
  probeMedia,
  run,
  sha256OfFile,
  throwIfCancelled,
  type MovieTools,
} from "../movie-projects/movieMedia.js";
import type { MovieRoute } from "../movie-projects/movieRoutes.js";

const SYNTHETIC_PALETTE = [
  "d93829", // crimson
  "1e824c", // emerald
  "2463eb", // cobalt
  "d9822b", // amber
  "7c3aed", // violet
  "0d9488", // teal
  "db2777", // magenta
  "4d7c0f", // olive
] as const;

export function syntheticShotColorHex(prompt: string, seed: number): string {
  const digest = createHash("sha256").update(`${prompt}\u0000${seed}`).digest();
  // Mix palette choice with subtle channel offsets so distinct prompts yield clearly distinct RGB values.
  const base = SYNTHETIC_PALETTE[digest[0]! % SYNTHETIC_PALETTE.length]!;
  const clampByte = (value: number) => Math.max(16, Math.min(239, value));
  const r = clampByte(Number.parseInt(base.slice(0, 2), 16) + ((digest[1]! % 31) - 15));
  const g = clampByte(Number.parseInt(base.slice(2, 4), 16) + ((digest[2]! % 31) - 15));
  const b = clampByte(Number.parseInt(base.slice(4, 6), 16) + ((digest[3]! % 31) - 15));
  return [r, g, b].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Counts exact decoded video frames via ffprobe. */
export async function probeVideoFrameCount(tools: MovieTools, videoPath: string, signal?: AbortSignal): Promise<number> {
  throwIfCancelled(signal);
  const { stdout } = await run(
    tools.ffprobe,
    [
      "-v", "error",
      "-select_streams", "v:0",
      "-count_frames",
      "-show_entries", "stream=nb_read_frames",
      "-of", "default=noprint_wrappers=1:nokey=1",
      videoPath,
    ],
    { timeoutMs: 60_000, ...(signal ? { signal } : {}) },
  );
  const count = Number.parseInt(stdout.trim(), 10);
  if (!Number.isInteger(count) || count < 1) {
    throw new Error(`Could not determine frame count of "${videoPath}".`);
  }
  return count;
}

export interface ExtractedLastFrame {
  sha256: string;
  bytes: number;
  frameIndex: number;
  totalFrames: number;
}

/**
 * Extracts the exact final video frame (index `totalFrames - 1`) to a PNG file atomically.
 * Removes any `.partial.png` file on failure or cancellation.
 */
export async function extractLastFramePng(input: {
  tools: MovieTools;
  videoPath: string;
  outPath: string;
  signal?: AbortSignal;
}): Promise<ExtractedLastFrame> {
  throwIfCancelled(input.signal);
  const totalFrames = await probeVideoFrameCount(input.tools, input.videoPath, input.signal);
  const frameIndex = totalFrames - 1;
  await mkdir(dirname(input.outPath), { recursive: true, mode: 0o700 });
  const partial = `${input.outPath}.${randomBytes(4).toString("hex")}.partial.png`;
  try {
    await run(
      input.tools.ffmpeg,
      [
        "-hide_banner", "-nostdin", "-y", "-v", "error",
        "-i", input.videoPath,
        "-vf", `select=eq(n\\,${frameIndex})`,
        "-fps_mode", "vfr",
        "-frames:v", "1",
        "-f", "image2",
        "-c:v", "png",
        partial,
      ],
      { timeoutMs: 60_000, ...(input.signal ? { signal: input.signal } : {}) },
    );
    const info = await stat(partial).catch(() => null);
    if (!info?.isFile() || info.size === 0) {
      throw new Error("FFmpeg finished without writing the extracted last-frame PNG.");
    }
    await rename(partial, input.outPath);
    const sha256 = await sha256OfFile(input.outPath);
    return { sha256, bytes: info.size, frameIndex, totalFrames };
  } catch (error) {
    await rm(partial, { force: true }).catch(() => undefined);
    throw error;
  }
}

/**
 * Built-in deterministic local synthetic storyboard route (FFmpeg, NOT a generative model).
 * When a conditioning last-frame PNG is provided in `referenceImages[0]`, frame 0 starts directly
 * from that conditioning frame before transitioning into the shot's own deterministic scene color,
 * so frame-0 continuity handoff and per-shot visual lineage are honest and verifiable.
 */
export function createSyntheticStoryboardRoute(getTools: () => Promise<MovieTools> = locateMovieTools): MovieRoute {
  return {
    info: {
      id: LOCAL_SYNTHETIC_STORYBOARD_ROUTE_ID,
      label: "Local synthetic storyboard renderer (FFmpeg, not a generative model)",
      kind: "local",
      maxClipSeconds: 30,
      model: "ffmpeg-synthetic-storyboard",
      note: "Deterministic local FFmpeg scene renderer. Starts from the previous shot's extracted last frame when provided, then renders a distinct scene color per shot. Not a neural video model.",
      traits: { videoModel: false, referenceImages: true, audio: false },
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
      throwIfCancelled(request.signal);
      const tools = await getTools();
      const totalFrames = Math.max(2, Math.round(request.durationSeconds * request.fps));
      const colorHex = syntheticShotColorHex(request.prompt, request.seed);
      const conditioningImage = request.referenceImages[0];
      const durationText = (totalFrames / request.fps).toFixed(4);
      const args: string[] = ["-hide_banner", "-nostdin", "-y", "-v", "error"];
      if (conditioningImage) {
        const initFrames = Math.max(1, Math.min(Math.floor(totalFrames / 3), Math.max(1, Math.round(request.fps * 0.2))));
        const bodyFrames = Math.max(1, totalFrames - initFrames);
        const bodySeconds = (bodyFrames / request.fps + 0.5).toFixed(4);
        args.push(
          "-loop", "1", "-framerate", String(request.fps), "-i", conditioningImage,
          "-f", "lavfi", "-i", `color=c=0x${colorHex}:s=${request.width}x${request.height}:r=${request.fps}:d=${bodySeconds}`,
          "-filter_complex",
          `[0:v]scale=${request.width}:${request.height}:force_original_aspect_ratio=decrease,pad=${request.width}:${request.height}:(ow-iw)/2:(oh-ih)/2:black,setsar=1,trim=end_frame=${initFrames},setpts=PTS-STARTPTS,format=yuv420p[v0];` +
            `[1:v]trim=end_frame=${bodyFrames},setpts=PTS-STARTPTS,setsar=1,format=yuv420p[v1];` +
            `[v0][v1]concat=n=2:v=1:a=0[vout]`,
          "-map", "[vout]",
        );
      } else {
        args.push(
          "-f", "lavfi", "-i", `color=c=0x${colorHex}:s=${request.width}x${request.height}:r=${request.fps}:d=${durationText}`,
          "-vf", `trim=end_frame=${totalFrames},setpts=PTS-STARTPTS,setsar=1,format=yuv420p`,
        );
      }
      args.push(
        "-c:v", "libx264", "-preset", "veryfast", "-crf", "16", "-pix_fmt", "yuv420p",
        "-map_metadata", "-1", "-fflags", "+bitexact", "-flags:v", "+bitexact",
        "-threads", "1", "-movflags", "+faststart",
        request.outPath,
      );
      try {
        await run(tools.ffmpeg, args, { timeoutMs: 120_000, ...(request.signal ? { signal: request.signal } : {}) });
      } catch (error) {
        await rm(request.outPath, { force: true }).catch(() => undefined);
        throw error;
      }
    },
  };
}

export interface JoinStoryboardClipInput {
  shotId: string;
  clipPath: string;
  durationSeconds: number;
}

export interface JoinedStoryboardClipResult {
  sha256: string;
  bytes: number;
  frames: number;
  durationSeconds: number;
  width: number;
  height: number;
  fps: number;
}

/**
 * Conforms and concatenates storyboard shot clips in their exact current order into a single
 * playable H.264 MP4 (capped at <=120 s). Writes to a `.partial.mp4` file and renames atomically.
 */
export async function joinStoryboardClips(input: {
  tools: MovieTools;
  clips: readonly JoinStoryboardClipInput[];
  width: number;
  height: number;
  fps: number;
  outPath: string;
  signal?: AbortSignal;
}): Promise<JoinedStoryboardClipResult> {
  throwIfCancelled(input.signal);
  if (input.clips.length === 0) {
    throw new Error("At least one shot clip is required to join the final clip.");
  }
  const plannedSeconds = input.clips.reduce((sum, clip) => sum + clip.durationSeconds, 0);
  if (plannedSeconds > VIDEO_STORYBOARD_MAX_TOTAL_SECONDS + 1e-6) {
    throw new Error(
      `Storyboard clips total ${plannedSeconds.toFixed(1)} s, exceeding the ${VIDEO_STORYBOARD_MAX_TOTAL_SECONDS} s (2:00) limit.`,
    );
  }
  await mkdir(dirname(input.outPath), { recursive: true, mode: 0o700 });
  const partial = `${input.outPath}.${randomBytes(4).toString("hex")}.partial.mp4`;
  const args: string[] = ["-hide_banner", "-nostdin", "-y", "-v", "error"];
  const filters: string[] = [];
  const labels: string[] = [];
  let expectedFrames = 0;

  for (const [index, clip] of input.clips.entries()) {
    const frames = Math.max(1, Math.round(clip.durationSeconds * input.fps));
    expectedFrames += frames;
    args.push("-i", clip.clipPath);
    filters.push(
      `[${index}:v:0]fps=${input.fps},scale=${input.width}:${input.height}:force_original_aspect_ratio=decrease,` +
        `pad=${input.width}:${input.height}:(ow-iw)/2:(oh-ih)/2:black,setsar=1,` +
        `tpad=stop_mode=clone:stop=${frames},trim=end_frame=${frames},setpts=PTS-STARTPTS,format=yuv420p[v${index}]`,
    );
    labels.push(`[v${index}]`);
  }
  filters.push(`${labels.join("")}concat=n=${labels.length}:v=1:a=0[vout]`);
  args.push(
    "-filter_complex", filters.join(";"),
    "-map", "[vout]",
    "-r", String(input.fps),
    "-c:v", "libx264", "-preset", "veryfast", "-crf", "18", "-pix_fmt", "yuv420p",
    "-map_metadata", "-1", "-fflags", "+bitexact", "-flags:v", "+bitexact",
    "-threads", "1", "-movflags", "+faststart",
    partial,
  );

  try {
    await run(input.tools.ffmpeg, args, { timeoutMs: 10 * 60_000, ...(input.signal ? { signal: input.signal } : {}) });
    throwIfCancelled(input.signal);
    const probed = await probeMedia(input.tools, partial);
    const frameCount = await probeVideoFrameCount(input.tools, partial, input.signal);
    if (!probed.hasVideo || probed.width !== input.width || probed.height !== input.height) {
      throw new Error(
        `Joined clip verification failed: expected ${input.width}x${input.height}, got ${probed.width}x${probed.height}.`,
      );
    }
    if (frameCount !== expectedFrames) {
      throw new Error(`Joined clip verification failed: expected ${expectedFrames} frames, got ${frameCount}.`);
    }
    const durationSeconds = Math.round((frameCount / input.fps) * 1000) / 1000;
    if (durationSeconds > VIDEO_STORYBOARD_MAX_TOTAL_SECONDS + 0.5) {
      throw new Error(`Joined clip duration (${durationSeconds} s) exceeded the 120 s limit.`);
    }
    await rename(partial, input.outPath);
    const info = await stat(input.outPath);
    const sha256 = await sha256OfFile(input.outPath);
    return { sha256, bytes: info.size, frames: frameCount, durationSeconds, width: input.width, height: input.height, fps: input.fps };
  } catch (error) {
    await rm(partial, { force: true }).catch(() => undefined);
    throw error;
  }
}

export interface StoryboardChatPlanner {
  listModels(signal?: AbortSignal): Promise<string[]>;
  complete(input: {
    model: string;
    messages: readonly { role: "system" | "user"; content: string }[];
    signal?: AbortSignal;
  }): Promise<string>;
}

const engineModelsSchema = z.object({
  data: z.array(z.object({ id: z.string().min(1).max(2048), capabilities: z.array(z.string().max(64)).max(16).optional() }).passthrough()),
});
const engineCompletionSchema = z
  .object({
    choices: z
      .array(z.object({ message: z.object({ content: z.string().max(200_000).nullable().optional() }).passthrough() }).passthrough())
      .min(1),
  })
  .passthrough();

/** Loopback-only Orvlet Engine chat planner for optional model-assisted story-to-shot planning. */
export function createEngineStoryboardPlanner(options: {
  endpoint: () => Promise<OrvletEngineEndpoint>;
  fetch?: typeof fetch;
}): StoryboardChatPlanner {
  const fetchImpl = options.fetch ?? fetch;
  async function request(path: string, init: { method?: string; body?: string; signal?: AbortSignal; timeoutMs: number }) {
    const endpoint = await options.endpoint();
    if (!isOrvletEngineBaseUrl(endpoint.baseUrl)) {
      throw new Error("The Orvlet Engine endpoint is not a loopback address.");
    }
    const timeout = AbortSignal.timeout(init.timeoutMs);
    const signal = init.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
    const response = await fetchImpl(`${endpoint.baseUrl}${path}`, {
      method: init.method ?? "GET",
      headers: {
        Authorization: `Bearer ${endpoint.token}`,
        ...(init.body ? { "Content-Type": "application/json" } : {}),
      },
      ...(init.body ? { body: init.body } : {}),
      signal,
      redirect: "error",
    });
    if (!response.ok) throw new Error(`The Orvlet Engine answered ${response.status}.`);
    return response.json();
  }
  return {
    async listModels(signal) {
      const parsed = engineModelsSchema.safeParse(await request("/models", { timeoutMs: 20_000, ...(signal ? { signal } : {}) }));
      if (!parsed.success) return [];
      return parsed.data.data.filter((model) => model.capabilities?.includes("chat")).map((model) => model.id);
    },
    async complete(input) {
      const answer = engineCompletionSchema.safeParse(
        await request("/chat/completions", {
          method: "POST",
          body: JSON.stringify({
            model: input.model,
            messages: input.messages,
            temperature: 0.4,
            max_tokens: 1800,
            enable_thinking: false,
            stream: false,
          }),
          timeoutMs: 180_000,
          ...(input.signal ? { signal: input.signal } : {}),
        }),
      );
      if (!answer.success) throw new Error("The planner model returned an unreadable completion.");
      return answer.data.choices[0]?.message.content ?? "";
    },
  };
}
