// Seam crossfade of a long clip made in overlapping windows (specs/video-long-windows.md, row 1634).
// Node only (FFmpeg child processes): used by `orvlet serve` video jobs and the desktop Local Host.
// Streams decoded frames window by window through FFmpeg: only the previous window's overlap frames
// are held in memory, so composing a long clip uses about as much memory as one overlap.
import { spawn, type ChildProcessByStdio } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import { rename, rm } from "node:fs/promises";
import { frameSource, type WindowPlan } from "./video-window-plan.js";

export class ComposeError extends Error {
  constructor(message: string) {
    super(message);
  }
}

export interface VideoGeometry {
  width: number;
  height: number;
}

/** Width and height of the first video stream (ffprobe). */
export async function probeGeometry(ffprobe: string, file: string): Promise<VideoGeometry & { frames: number }> {
  const out = await capture(ffprobe, ["-v", "error", "-select_streams", "v:0", "-count_frames", "-show_entries", "stream=width,height,nb_read_frames", "-of", "json", file]);
  const stream = (JSON.parse(out) as { streams?: Array<{ width?: number; height?: number; nb_read_frames?: string }> }).streams?.[0];
  if (!stream?.width || !stream.height) throw new ComposeError(`${file} has no video stream.`);
  return { width: stream.width, height: stream.height, frames: Number(stream.nb_read_frames ?? 0) };
}

function capture(file: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
    child.stderr.on("data", (chunk: Buffer) => (stderr = (stderr + chunk.toString("utf8")).slice(-2_000)));
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve(stdout) : reject(new ComposeError(`${file} exited ${code}: ${stderr.trim()}`))));
  });
}

/** Yields the frames of a video as packed RGB24 buffers. */
export async function* decodeFrames(ffmpeg: string, file: string, geometry: VideoGeometry, signal?: AbortSignal): AsyncGenerator<Buffer> {
  const size = geometry.width * geometry.height * 3;
  const child = spawn(ffmpeg, ["-hide_banner", "-nostdin", "-v", "error", "-i", file, "-f", "rawvideo", "-pix_fmt", "rgb24", "-"], { stdio: ["ignore", "pipe", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => (stderr = (stderr + chunk.toString("utf8")).slice(-2_000)));
  const closed = new Promise<number | null>((resolve) => child.on("close", resolve));
  const onAbort = () => child.kill("SIGKILL");
  signal?.addEventListener("abort", onAbort, { once: true });
  let pending: Buffer = Buffer.alloc(0);
  try {
    for await (const chunk of child.stdout as AsyncIterable<Buffer>) {
      pending = pending.length === 0 ? chunk : Buffer.concat([pending, chunk]);
      while (pending.length >= size) {
        yield Buffer.from(pending.subarray(0, size));
        pending = pending.subarray(size);
      }
    }
    const code = await closed;
    if (signal?.aborted) throw new ComposeError("Composing was cancelled.");
    if (code !== 0) throw new ComposeError(`ffmpeg could not decode ${file}: ${stderr.trim()}`);
  } finally {
    signal?.removeEventListener("abort", onAbort);
    if (child.exitCode === null) child.kill("SIGKILL");
  }
}

function blend(from: Buffer, to: Buffer, weight: number): Buffer {
  const out = Buffer.allocUnsafe(from.length);
  const keep = 1 - weight;
  for (let i = 0; i < from.length; i += 1) out[i] = Math.round(from[i]! * keep + to[i]! * weight);
  return out;
}

function startEncoder(ffmpeg: string, geometry: VideoGeometry, fps: number, out: string): ChildProcessByStdio<Writable, null, Readable> {
  return spawn(
    ffmpeg,
    [
      "-hide_banner", "-nostdin", "-y", "-v", "error",
      "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", `${geometry.width}x${geometry.height}`, "-r", String(fps), "-i", "-",
      "-c:v", "libx264", "-preset", "medium", "-crf", "12", "-pix_fmt", "yuv420p", "-movflags", "+faststart", "-f", "mp4", out,
    ],
    { stdio: ["pipe", "ignore", "pipe"] },
  );
}

export interface ComposeResult {
  frames: number;
  /** Output frames that are crossfades, for the receipt. */
  blendedFrames: number;
}

/**
 * Writes the long clip: every output frame from one window or a crossfade of two neighbouring
 * windows (`frameSource`). Writes `<out>.partial` and renames it into place.
 */
export async function composeWindows(input: {
  ffmpeg: string;
  ffprobe: string;
  plan: WindowPlan;
  windowFiles: readonly string[];
  fps: number;
  outPath: string;
  signal?: AbortSignal;
}): Promise<ComposeResult> {
  const { plan, windowFiles } = input;
  if (windowFiles.length !== plan.windows.length) throw new ComposeError("Every window must be made before the clip is composed.");
  const geometry = await probeGeometry(input.ffprobe, windowFiles[0]!);
  for (const file of windowFiles.slice(1)) {
    const next = await probeGeometry(input.ffprobe, file);
    if (next.width !== geometry.width || next.height !== geometry.height) throw new ComposeError("The windows have different sizes.");
  }
  const partial = `${input.outPath}.partial`;
  await rm(partial, { force: true });
  const encoder = startEncoder(input.ffmpeg, geometry, input.fps, partial);
  let encoderError = "";
  encoder.stderr.on("data", (chunk: Buffer) => (encoderError = (encoderError + chunk.toString("utf8")).slice(-2_000)));
  const encoded = new Promise<number | null>((resolve) => encoder.on("close", resolve));
  const write = async (frame: Buffer) => {
    if (!encoder.stdin.write(frame)) await new Promise<void>((resolve) => encoder.stdin.once("drain", resolve));
  };
  let written = 0;
  let blended = 0;
  try {
    // Frames of the previous window that fall inside the next overlap, by their output position.
    let carried = new Map<number, Buffer>();
    for (const window of plan.windows) {
      const next = plan.windows[window.index + 1];
      const keepFrom = next ? next.startFrame : Number.POSITIVE_INFINITY;
      const nextCarried = new Map<number, Buffer>();
      let local = 0;
      for await (const frame of decodeFrames(input.ffmpeg, windowFiles[window.index]!, geometry, input.signal)) {
        const position = window.startFrame + local;
        local += 1;
        if (position >= plan.totalFrames) continue;
        if (position >= keepFrom) {
          // Written when the next window is read, as itself or as a crossfade.
          nextCarried.set(position, frame);
          continue;
        }
        const source = frameSource(plan, position);
        if (source.kind === "window" && source.window === window.index) {
          await write(frame);
        } else if (source.kind === "window") {
          const previous = carried.get(position);
          if (!previous) throw new ComposeError(`Frame ${position} of the previous window is missing.`);
          await write(previous);
        } else {
          const previous = carried.get(position);
          if (!previous) throw new ComposeError(`Frame ${position} of the previous window is missing.`);
          await write(blend(previous, frame, source.weight));
          blended += 1;
        }
        written += 1;
      }
      const needed = Math.min(window.frames, plan.totalFrames - window.startFrame);
      if (local < needed) throw new ComposeError(`Window ${window.index + 1} has ${local} frames; ${needed} are needed.`);
      carried = nextCarried;
    }
    encoder.stdin.end();
    const code = await encoded;
    if (code !== 0) throw new ComposeError(`ffmpeg could not encode the clip: ${encoderError.trim()}`);
    if (written !== plan.totalFrames) throw new ComposeError(`Composed ${written} frames; the plan has ${plan.totalFrames}.`);
    await rename(partial, input.outPath);
    return { frames: written, blendedFrames: blended };
  } catch (error) {
    encoder.kill("SIGKILL");
    await encoded.catch(() => undefined);
    await rm(partial, { force: true });
    throw error;
  }
}
