// Local synthetic scene renderer and verifier of `orvlet video` (specs/video-creation.md). Runs the
// user's `ffmpeg`/`ffprobe` with argument arrays only; no shell, no network, no model.
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { rename, rm } from "node:fs/promises";
import {
  computeVideoTimeline,
  VIDEO_AUDIO_SAMPLE_RATE,
  videoTimelineFingerprint,
  type VideoProject,
  type VideoTimeline,
} from "@orvlet/shared/video-project";

export class VideoRenderError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "VideoRenderError";
  }
}

export interface VideoTools {
  ffmpeg: string;
  ffprobe: string;
}

function run(file: string, args: string[], timeoutMs = 15_000): Promise<boolean> {
  return new Promise((resolve) => {
    execFile(file, args, { timeout: timeoutMs }, (error) => resolve(!error));
  });
}

/** Finds working ffmpeg and ffprobe (env ORVLET_FFMPEG / ORVLET_FFPROBE override PATH lookup). */
export async function detectVideoTools(env: NodeJS.ProcessEnv): Promise<{ ffmpeg: string | undefined; ffprobe: string | undefined }> {
  const ffmpeg = env.ORVLET_FFMPEG || "ffmpeg";
  const ffprobe = env.ORVLET_FFPROBE || "ffprobe";
  return {
    ffmpeg: (await run(ffmpeg, ["-version"])) ? ffmpeg : undefined,
    ffprobe: (await run(ffprobe, ["-version"])) ? ffprobe : undefined,
  };
}

export function sha256Bytes(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function sha256File(path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    const stream = createReadStream(path);
    stream.on("error", reject);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

/** ffmpeg arguments for the whole project; `referencePaths` maps reference id to the still image. */
export function buildFfmpegArguments(
  project: VideoProject,
  timeline: VideoTimeline,
  referencePaths: ReadonlyMap<string, string>,
  outputPath: string,
): string[] {
  const { fps, width, height } = project;
  const args = ["-hide_banner", "-nostdin", "-y", "-v", "error"];
  const filters: string[] = [];
  let inputIndex = 0;
  const shotLabels: string[] = [];
  project.shots.forEach((shot, i) => {
    const frames = shot.durationFrames;
    const colour = `0x${shot.color.slice(1).toUpperCase()}`;
    const refs = shot.referenceIds.filter((id) => referencePaths.has(id));
    const boxW = Math.max(2, Math.floor(width / (refs.length + 1) / 2) * 2);
    const boxH = Math.max(2, Math.floor(height / 2 / 2) * 2);
    filters.push(`color=c=${colour}:s=${width}x${height}:r=${fps}:d=${frames / fps + 1},format=yuv420p,trim=end_frame=${frames},setpts=PTS-STARTPTS[bg${i}]`);
    let current = `bg${i}`;
    refs.forEach((id, j) => {
      args.push("-loop", "1", "-framerate", String(fps), "-i", referencePaths.get(id) as string);
      filters.push(
        `[${inputIndex}:v]scale=w=${boxW}:h=${boxH}:force_original_aspect_ratio=decrease,format=rgba,trim=end_frame=${frames},setpts=PTS-STARTPTS[rf${i}_${j}]`,
      );
      inputIndex += 1;
      const next = `ov${i}_${j}`;
      filters.push(`[${current}][rf${i}_${j}]overlay=x=W*${j + 1}/${refs.length + 1}-w/2:y=(H-h)/2:shortest=1[${next}]`);
      current = next;
    });
    filters.push(`[${current}]setsar=1,fps=${fps}[v${i}]`);
    shotLabels.push(`[v${i}]`);
  });
  filters.push(`${shotLabels.join("")}concat=n=${shotLabels.length}:v=1:a=0[vout]`);
  filters.push(...cueAudioFilters(timeline));
  args.push(...encodeArguments(project, filters, outputPath));
  return args;
}

/** The project's sound: silence of the exact length with each cue's tone mixed in, labelled [aout]. */
export function cueAudioFilters(timeline: VideoTimeline): string[] {
  const filters = [`anullsrc=r=${VIDEO_AUDIO_SAMPLE_RATE}:cl=mono,atrim=end_sample=${timeline.totalSamples},asetpts=PTS-STARTPTS[a0]`];
  const mix = ["[a0]"];
  timeline.cues.forEach((cue, k) => {
    filters.push(
      `sine=f=${cue.frequencyHz}:r=${VIDEO_AUDIO_SAMPLE_RATE}:d=${cue.durationSamples / VIDEO_AUDIO_SAMPLE_RATE + 1},atrim=end_sample=${cue.durationSamples},asetpts=PTS-STARTPTS,volume=${cue.gain * 8},adelay=delays=${cue.startSample}S:all=1[ac${k}]`,
    );
    mix.push(`[ac${k}]`);
  });
  filters.push(`${mix.join("")}amix=inputs=${mix.length}:normalize=0:duration=first:dropout_transition=0,atrim=end_sample=${timeline.totalSamples}[aout]`);
  return filters;
}

/** Encoder arguments of a project render from a filter graph with [vout] and [aout]. */
export function encodeArguments(project: VideoProject, filters: readonly string[], outputPath: string): string[] {
  const { fps } = project;
  return [
    "-filter_complex",
    filters.join(";"),
    "-map",
    "[vout]",
    "-map",
    "[aout]",
    "-c:v",
    "libx264",
    "-preset",
    "veryfast",
    "-crf",
    "16",
    "-pix_fmt",
    "yuv420p",
    "-r",
    String(fps),
    "-c:a",
    "aac",
    "-b:a",
    "192k",
    "-ar",
    String(VIDEO_AUDIO_SAMPLE_RATE),
    "-movflags",
    "+faststart",
    "-metadata",
    `comment=orvlet-video:${videoTimelineFingerprint(project)}`,
    "-f",
    "mp4",
    outputPath,
  ];
}

export interface RenderOptions {
  project: VideoProject;
  referencePaths: ReadonlyMap<string, string>;
  tools: VideoTools;
  /** Final path; the render goes to `<path>.partial` first. */
  outputPath: string;
  signal?: AbortSignal;
  /** Called after ffmpeg exits successfully and before the file is moved into place. */
  beforeCommit?: () => Promise<void>;
}

export async function renderSyntheticVideo(options: RenderOptions): Promise<{ sha256: string; frames: number; seconds: number }> {
  const timeline = computeVideoTimeline(options.project);
  const partial = `${options.outputPath}.partial`;
  const args = buildFfmpegArguments(options.project, timeline, options.referencePaths, partial);
  await rm(partial, { force: true });
  try {
    await new Promise<void>((resolve, reject) => {
      const child = spawn(options.tools.ffmpeg, args, { stdio: ["ignore", "ignore", "pipe"] });
      let stderr = "";
      child.stderr.on("data", (chunk: Buffer) => {
        if (stderr.length < 4000) stderr += chunk.toString("utf8");
      });
      const onAbort = () => child.kill("SIGKILL");
      if (options.signal?.aborted) onAbort();
      options.signal?.addEventListener("abort", onAbort, { once: true });
      child.on("error", (error) => reject(new VideoRenderError("render-failed", `Could not start ffmpeg: ${error.message}`)));
      child.on("close", (code, signal) => {
        options.signal?.removeEventListener("abort", onAbort);
        if (options.signal?.aborted) reject(new VideoRenderError("cancelled", "Rendering was cancelled; no output was kept."));
        else if (code === 0) resolve();
        else reject(new VideoRenderError("render-failed", `ffmpeg failed (${signal ?? `exit ${code}`}): ${stderr.trim().split("\n").slice(-3).join(" ")}`));
      });
    });
    await options.beforeCommit?.();
    await rename(partial, options.outputPath);
  } catch (error) {
    await rm(partial, { force: true });
    throw error;
  }
  return { sha256: await sha256File(options.outputPath), frames: timeline.totalFrames, seconds: timeline.totalSeconds };
}

// ---------------------------------------------------------------------------------------------
// Verification of rendered media

export interface VideoVerifyCheck {
  name: string;
  ok: boolean;
  detail: string;
}
export interface VideoVerifyReport {
  ok: boolean;
  file: string;
  fingerprintInFile: string | undefined;
  expectedFingerprint: string;
  frames: number;
  checks: VideoVerifyCheck[];
}

function capture(file: string, args: string[], maxBytes = 512 * 1024 * 1024): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { stdio: ["ignore", "pipe", "pipe"] });
    const chunks: Buffer[] = [];
    let size = 0;
    child.stdout.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBytes) {
        child.kill("SIGKILL");
        reject(new VideoRenderError("verify-too-large", "Decoded media exceeded the verification limit."));
        return;
      }
      chunks.push(chunk);
    });
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderr.length < 2000) stderr += chunk.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve(Buffer.concat(chunks)) : reject(new VideoRenderError("verify-failed", `${file} exited ${code}: ${stderr.trim()}`))));
  });
}

function hexToRgb(hex: string): [number, number, number] {
  return [parseInt(hex.slice(1, 3), 16), parseInt(hex.slice(3, 5), 16), parseInt(hex.slice(5, 7), 16)];
}

/** Inspects the rendered file: frame count, shot cut positions, audio length and each cue's onset/offset. */
/** 32x18 grey frames of a video, for frame identity checks. */
async function thumbnails(tools: VideoTools, file: string, project: VideoProject): Promise<Buffer[]> {
  const raw = await capture(tools.ffmpeg, ["-v", "error", "-i", file, "-vf", `fps=${project.fps},scale=${project.width}:${project.height}:force_original_aspect_ratio=decrease,pad=${project.width}:${project.height}:(ow-iw)/2:(oh-ih)/2,scale=32:18,format=gray`, "-f", "rawvideo", "-"]);
  const size = 32 * 18;
  return Array.from({ length: Math.floor(raw.length / size) }, (_, i) => raw.subarray(i * size, (i + 1) * size));
}

function thumbnailPsnr(a: Buffer, b: Buffer): number {
  let sum = 0;
  for (let i = 0; i < a.length; i += 1) sum += ((a[i] ?? 0) - (b[i] ?? 0)) ** 2;
  const mse = sum / a.length;
  return mse === 0 ? Number.POSITIVE_INFINITY : 10 * Math.log10((255 * 255) / mse);
}

/** Frame identity threshold of a shot boundary against the clip it came from (after re-encoding). */
export const GENERATIVE_BOUNDARY_PSNR_MIN = 24;

export async function verifyRenderedVideo(project: VideoProject, file: string, tools: VideoTools, generativeClips?: readonly string[]): Promise<VideoVerifyReport> {
  const timeline = computeVideoTimeline(project);
  const checks: VideoVerifyCheck[] = [];
  const add = (name: string, ok: boolean, detail: string) => checks.push({ name, ok, detail });
  const probe = JSON.parse(
    (
      await capture(tools.ffprobe, [
        "-v",
        "error",
        "-count_frames",
        "-show_entries",
        "stream=codec_type,nb_read_frames,width,height,duration:format_tags=comment",
        "-of",
        "json",
        file,
      ])
    ).toString("utf8"),
  ) as {
    streams: { codec_type: string; nb_read_frames?: string; width?: number; height?: number; duration?: string }[];
    format?: { tags?: { comment?: string } };
  };
  const video = probe.streams.find((s) => s.codec_type === "video");
  const audio = probe.streams.find((s) => s.codec_type === "audio");
  const frames = Number(video?.nb_read_frames ?? 0);
  add("frame-count", frames === timeline.totalFrames, `${frames} frames rendered, ${timeline.totalFrames} expected`);
  add("size", video?.width === project.width && video?.height === project.height, `${video?.width}x${video?.height}, expected ${project.width}x${project.height}`);
  const comment = probe.format?.tags?.comment;
  const expectedFingerprint = videoTimelineFingerprint(project);
  add("fingerprint", comment === `orvlet-video:${expectedFingerprint}`, `file says ${comment ?? "nothing"}, project is ${expectedFingerprint}`);
  const audioSeconds = Number(audio?.duration ?? 0);
  add("audio-duration", Math.abs(audioSeconds - timeline.totalSeconds) <= 1 / project.fps + 0.03, `audio ${audioSeconds.toFixed(3)} s, video ${timeline.totalSeconds.toFixed(3)} s`);

  if (generativeClips) {
    // A generated shot has no colour to check: its first and last frames must be the clip's, at the
    // timeline's frame positions, and the frame after a cut must be the next clip's first frame.
    const draft = await thumbnails(tools, file, project);
    for (const [index, shot] of project.shots.entries()) {
      const span = timeline.shots[index]!;
      const clip = await thumbnails(tools, generativeClips[index]!, project);
      const first = draft[span.startFrame];
      const last = draft[span.endFrame - 1];
      const clipLast = clip[Math.min(shot.durationFrames, clip.length) - 1];
      const firstPsnr = first && clip[0] ? thumbnailPsnr(first, clip[0]) : 0;
      const lastPsnr = last && clipLast ? thumbnailPsnr(last, clipLast) : 0;
      add(
        `shot-${shot.id}-boundaries`,
        firstPsnr >= GENERATIVE_BOUNDARY_PSNR_MIN && lastPsnr >= GENERATIVE_BOUNDARY_PSNR_MIN,
        `frames ${span.startFrame} and ${span.endFrame - 1} match the shot's clip at ${firstPsnr.toFixed(1)} dB and ${lastPsnr.toFixed(1)} dB (at least ${GENERATIVE_BOUNDARY_PSNR_MIN})`,
      );
      const next = project.shots[index + 1];
      if (next && draft[span.endFrame]) {
        const nextClip = await thumbnails(tools, generativeClips[index + 1]!, project);
        const toNext = nextClip[0] ? thumbnailPsnr(draft[span.endFrame]!, nextClip[0]) : 0;
        const toThis = clipLast ? thumbnailPsnr(draft[span.endFrame]!, clipLast) : Number.POSITIVE_INFINITY;
        add(`shot-${shot.id}-cut`, toNext >= GENERATIVE_BOUNDARY_PSNR_MIN && toNext > toThis, `frame ${span.endFrame} matches the next clip at ${toNext.toFixed(1)} dB (this clip ${toThis.toFixed(1)} dB)`);
      }
    }
  }

  // Frame colours: decode only a 2x2 corner of every frame (the reference still never covers it).
  const raw = generativeClips ? Buffer.alloc(0) : await capture(tools.ffmpeg, ["-v", "error", "-i", file, "-vf", "crop=2:2:0:0", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"]);
  const perFrame = 12;
  const decodedFrames = Math.floor(raw.length / perFrame);
  const pixel = (frame: number): [number, number, number] => [raw[frame * perFrame] as number, raw[frame * perFrame + 1] as number, raw[frame * perFrame + 2] as number];
  const near = (a: [number, number, number], b: [number, number, number]) => Math.max(Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1]), Math.abs(a[2] - b[2])) <= 14;
  for (const [index, shot] of generativeClips ? [] : project.shots.entries()) {
    const span = timeline.shots[index]!;
    const want = hexToRgb(shot.color);
    const first = span.startFrame < decodedFrames ? pixel(span.startFrame) : undefined;
    const last = span.endFrame - 1 < decodedFrames ? pixel(span.endFrame - 1) : undefined;
    add(
      `shot-${shot.id}-boundaries`,
      first !== undefined && last !== undefined && near(first, want) && near(last, want),
      `frames ${span.startFrame}-${span.endFrame - 1} expected ${shot.color}; first ${first?.join(",")} last ${last?.join(",")}`,
    );
    const after = span.endFrame < decodedFrames ? pixel(span.endFrame) : undefined;
    const next = project.shots[index + 1];
    if (next && after && shot.color !== next.color) {
      add(`shot-${shot.id}-cut`, near(after, hexToRgb(next.color)) && !near(after, want), `frame ${span.endFrame} is ${after.join(",")}, next shot ${next.color}`);
    }
  }

  // Audio: decode mono PCM and find each isolated cue's onset and release in 5 ms blocks.
  const pcm = await capture(tools.ffmpeg, ["-v", "error", "-i", file, "-vn", "-f", "s16le", "-ac", "1", "-ar", String(VIDEO_AUDIO_SAMPLE_RATE), "-"]);
  const samples = Math.floor(pcm.length / 2);
  const block = VIDEO_AUDIO_SAMPLE_RATE / 200;
  const rms = (start: number, end: number): number => {
    let sum = 0;
    const from = Math.max(0, start);
    const to = Math.min(samples, end);
    for (let i = from; i < to; i += 1) {
      const v = pcm.readInt16LE(i * 2) / 32768;
      sum += v * v;
    }
    return to > from ? Math.sqrt(sum / (to - from)) : 0;
  };
  const toleranceSamples = Math.ceil(VIDEO_AUDIO_SAMPLE_RATE / project.fps) + VIDEO_AUDIO_SAMPLE_RATE * 0.012;
  const concurrent = (cue: (typeof timeline.cues)[number]) =>
    timeline.cues.some((o) => o.id !== cue.id && o.startSample < cue.startSample + cue.durationSamples + toleranceSamples && o.startSample + o.durationSamples + toleranceSamples > cue.startSample);
  add("audio-samples", Math.abs(samples - timeline.totalSamples) <= VIDEO_AUDIO_SAMPLE_RATE / project.fps + 1024, `${samples} samples decoded, ${timeline.totalSamples} expected`);
  for (const cue of timeline.cues) {
    if (concurrent(cue)) {
      add(`cue-${cue.id}`, true, "skipped onset check: overlaps another cue");
      continue;
    }
    const threshold = (cue.gain / Math.SQRT2) * 0.25;
    const cueEnd = cue.startSample + cue.durationSamples;
    const others = timeline.cues.filter((o) => o.id !== cue.id);
    // Search only between the neighbouring cues so another cue's tone is never mistaken for this one.
    const previousEnd = Math.max(0, ...others.filter((o) => o.startSample + o.durationSamples <= cue.startSample).map((o) => o.startSample + o.durationSamples));
    const nextStart = Math.min(samples, ...others.filter((o) => o.startSample >= cueEnd).map((o) => o.startSample));
    const windowStart = Math.max(previousEnd, cue.startSample - VIDEO_AUDIO_SAMPLE_RATE * 0.25);
    const windowEnd = Math.min(nextStart, cueEnd + VIDEO_AUDIO_SAMPLE_RATE * 0.25);
    let onset = -1;
    for (let at = windowStart; at < cueEnd; at += block) {
      if (rms(at, at + block) > threshold) {
        onset = at;
        break;
      }
    }
    let release = -1;
    for (let at = windowEnd - block; at > cue.startSample; at -= block) {
      if (rms(at, at + block) > threshold) {
        release = at + block;
        break;
      }
    }
    const onsetError = onset < 0 ? Number.POSITIVE_INFINITY : onset - cue.startSample;
    const releaseError = release < 0 ? Number.POSITIVE_INFINITY : release - cueEnd;
    add(
      `cue-${cue.id}`,
      Math.abs(onsetError) <= toleranceSamples && Math.abs(releaseError) <= toleranceSamples,
      `onset ${(onsetError / VIDEO_AUDIO_SAMPLE_RATE * 1000).toFixed(1)} ms and release ${(releaseError / VIDEO_AUDIO_SAMPLE_RATE * 1000).toFixed(1)} ms from the timeline (tolerance ${(toleranceSamples / VIDEO_AUDIO_SAMPLE_RATE * 1000).toFixed(1)} ms)`,
    );
  }
  // Silence away from cues.
  const quiet = timeline.cues.length === 0 ? [[0, timeline.totalSamples]] : [];
  for (const [from, to] of quiet) {
    const level = rms(from as number + 2048, (to as number) - 2048);
    add("silence-without-cues", level < 0.002, `RMS ${level.toFixed(5)} over the whole track`);
  }
  return { ok: checks.every((c) => c.ok), file, fingerprintInFile: comment?.replace(/^orvlet-video:/u, ""), expectedFingerprint, frames, checks };
}
