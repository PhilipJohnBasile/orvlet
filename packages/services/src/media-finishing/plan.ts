import type { FinishingOperation, MediaProbe } from "./types.js";

export class FinishingRefusal extends Error {
  readonly code = "refused" as const;
}

export interface FinishingPlan {
  kind: MediaProbe["kind"];
  videoFilters: string[];
  audioFilters: string[];
  expectedWidth: number | null;
  expectedHeight: number | null;
  expectedFps: number | null;
  generatedDetail: boolean;
  outputExtension: string;
}

const DENOISE: Record<string, string> = {
  light: "hqdn3d=1.5:1.5:3:3",
  medium: "hqdn3d=3:3:6:6",
  strong: "hqdn3d=6:6:9:9",
};

const num = (n: number) => String(Number(n.toFixed(4)));

export function buildPlan(probe: MediaProbe, operations: readonly FinishingOperation[]): FinishingPlan {
  if (operations.length === 0) throw new FinishingRefusal("At least one operation is required.");
  const video = probe.video;
  const isVideo = probe.kind === "video";
  const isImage = probe.kind === "image";
  let width = video?.width ?? null;
  let height = video?.height ?? null;
  let fps = isVideo ? (video?.fps ?? null) : null;
  let generated = false;
  const videoFilters: string[] = [];
  const audioFilters: string[] = [];
  let audioTouched = false;

  for (const op of operations) {
    switch (op.kind) {
      case "spatial-upscale": {
        if (!video || width === null || height === null) {
          throw new FinishingRefusal("spatial-upscale needs an image or video input.");
        }
        let w: number;
        let h: number;
        if (op.factor !== undefined) {
          w = Math.round(width * op.factor);
          h = Math.round(height * op.factor);
          if (isVideo) {
            w -= w % 2;
            h -= h % 2;
          }
        } else {
          w = op.width as number;
          h = op.height as number;
        }
        if (isVideo && (w % 2 !== 0 || h % 2 !== 0)) {
          throw new FinishingRefusal("Video output width and height must be even for H.264.");
        }
        if (w < width || h < height) {
          throw new FinishingRefusal(
            `spatial-upscale target ${w}x${h} is smaller than the current ${width}x${height}.`,
          );
        }
        if (w > 16384 || h > 16384 || w * h > 100_000_000) {
          throw new FinishingRefusal(`spatial-upscale target ${w}x${h} exceeds the supported size.`);
        }
        videoFilters.push(`scale=${w}:${h}:flags=${op.algorithm}`);
        width = w;
        height = h;
        generated = true;
        break;
      }
      case "denoise":
        requireVisual(video, op.kind);
        videoFilters.push(DENOISE[op.strength] as string);
        generated = true;
        break;
      case "sharpen":
        requireVisual(video, op.kind);
        videoFilters.push(`unsharp=5:5:${num(op.amount)}:5:5:0`);
        generated = true;
        break;
      case "color":
        requireVisual(video, op.kind);
        videoFilters.push(
          `eq=brightness=${num(op.brightness)}:contrast=${num(op.contrast)}:saturation=${num(op.saturation)}:gamma=${num(op.gamma)}`,
        );
        break;
      case "frame-interpolate":
        if (!isVideo || fps === null) {
          throw new FinishingRefusal("frame-interpolate needs a video input with a known frame rate.");
        }
        if (op.fps <= fps) {
          throw new FinishingRefusal(
            `frame-interpolate target ${op.fps} fps does not exceed the source ${num(fps)} fps.`,
          );
        }
        // minterpolate/framerate need look-ahead and otherwise drop the final frames, which would
        // shorten the clip. Clone the last frame so the tail is kept, then the job trims to the
        // source duration (`-t`).
        videoFilters.push("tpad=stop_mode=clone:stop=4");
        videoFilters.push(
          op.mode === "blend"
            ? `framerate=fps=${num(op.fps)}`
            : `minterpolate=fps=${num(op.fps)}:mi_mode=mci:mc_mode=aobmc:me_mode=bidir:vsbmc=1`,
        );
        fps = op.fps;
        generated = true;
        break;
      case "learned-upscale": {
        if (!video || width === null || height === null) {
          throw new FinishingRefusal("learned-upscale needs an image or video input.");
        }
        let w = width * op.scale;
        let h = height * op.scale;
        if (isVideo) {
          w -= w % 2;
          h -= h % 2;
        }
        if (w > 16384 || h > 16384 || w * h > 100_000_000) {
          throw new FinishingRefusal(`learned-upscale target ${w}x${h} exceeds the supported size.`);
        }
        width = w;
        height = h;
        generated = true;
        break;
      }
      case "audio-finish":
        if (!probe.audio) throw new FinishingRefusal("audio-finish needs an input with an audio stream.");
        if (op.highpassHz !== undefined) audioFilters.push(`highpass=f=${num(op.highpassHz)}`);
        audioFilters.push(
          `loudnorm=I=${num(op.loudnessLufs)}:TP=${num(op.truePeakDb)}:LRA=11`,
        );
        audioTouched = true;
        break;
    }
  }
  if (isImage && audioTouched) throw new FinishingRefusal("audio-finish cannot apply to an image.");
  if (probe.kind === "audio" && videoFilters.length > 0) {
    throw new FinishingRefusal("Image and video operations cannot apply to an audio-only input.");
  }
  return {
    kind: probe.kind,
    videoFilters,
    audioFilters,
    expectedWidth: width,
    expectedHeight: height,
    expectedFps: fps,
    generatedDetail: generated,
    outputExtension: isImage ? "png" : probe.kind === "audio" ? "m4a" : "mp4",
  };
}

function requireVisual(video: MediaProbe["video"], kind: string): void {
  if (!video) throw new FinishingRefusal(`${kind} needs an image or video input.`);
}

export function buildLocalArguments(
  input: string,
  output: string,
  probe: MediaProbe,
  plan: FinishingPlan,
): string[] {
  const args = ["-hide_banner", "-nostdin", "-y", "-i", input, "-map_metadata", "0"];
  if (plan.kind === "image") {
    if (plan.videoFilters.length) args.push("-vf", plan.videoFilters.join(","));
    args.push("-frames:v", "1", "-c:v", "png", "-f", "image2", output);
    return args;
  }
  if (plan.kind === "audio") {
    args.push("-vn");
    if (plan.audioFilters.length) args.push("-af", plan.audioFilters.join(","));
    args.push("-c:a", "aac", "-b:a", "192k");
    if (probe.audio?.sampleRate) args.push("-ar", String(probe.audio.sampleRate));
    args.push("-f", "ipod", output);
    return args;
  }
  args.push("-map", "0:v:0");
  const trimTo = probe.video?.durationSeconds ?? probe.durationSeconds;
  if (plan.videoFilters.some((f) => f.startsWith("tpad=")) && trimTo) {
    args.push("-t", String(Number(trimTo.toFixed(6))));
  }
  if (probe.audio) args.push("-map", "0:a:0");
  if (plan.videoFilters.length) args.push("-vf", plan.videoFilters.join(","));
  args.push("-c:v", "libx264", "-pix_fmt", "yuv420p", "-crf", "16", "-preset", "medium");
  if (probe.audio) {
    if (plan.audioFilters.length) args.push("-af", plan.audioFilters.join(","));
    args.push("-c:a", "aac", "-b:a", "192k");
    if (probe.audio.sampleRate) args.push("-ar", String(probe.audio.sampleRate));
  }
  args.push("-movflags", "+faststart", "-f", "mp4", output);
  return args;
}
