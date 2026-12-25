// Rendering (specs/music-video-assembly.md "Rendering"): per-segment clips with frame-exact lyric
// strips, concatenation, beat flashes and a stream-copied source audio track.
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { compareAudioIdentity, probe, runTool } from "./ffmpeg.js";
import { overlayPng, stripHeight } from "./frames.js";
import { type MusicVideoProject, resolveProjectPath } from "./project.js";

export const RENDER_FPS = 25;
const BEAT_FLASH_FRAMES = 3;
const PALETTE = [
  [20, 40, 90],
  [220, 190, 90],
  [30, 90, 70],
  [200, 120, 150],
  [60, 60, 130],
  [210, 170, 60],
] as const;

export interface RenderResult {
  readonly output: string;
  readonly width: number;
  readonly height: number;
  readonly fps: number;
  readonly frames: number;
  readonly segments: number;
  readonly beatFlashes: number;
  readonly sourceAudioSha256: string;
  readonly exportAudioSha256: string;
  readonly audioUnchanged: boolean;
  /** How identity was decided: decoded PCM samples, or the compressed packets of a stream copy. */
  readonly audioCompare: "decoded-samples" | "compressed-packets";
}

export interface Segment {
  readonly shotId: string;
  readonly shotIndex: number;
  readonly startFrame: number;
  readonly endFrame: number;
  readonly lyric: string | undefined;
  readonly lyricIndex: number | undefined;
}

const frameOf = (seconds: number): number => Math.round(seconds * RENDER_FPS);

export function totalFrames(project: MusicVideoProject): number {
  return Math.ceil(project.audio.durationSec * RENDER_FPS);
}

export function lyricIntervals(project: MusicVideoProject): { startFrame: number; endFrame: number; text: string; index: number }[] {
  const total = totalFrames(project);
  return project.lyrics.lines.map((line, index) => ({
    index,
    startFrame: Math.min(total, frameOf(line.startSec)),
    endFrame: Math.min(total, frameOf(line.endSec)),
    text: line.text,
  }));
}

/** Frame ranges of every shot, split wherever a lyric line starts or ends. */
export function planSegments(project: MusicVideoProject): Segment[] {
  const total = totalFrames(project);
  const lyrics = lyricIntervals(project);
  const segments: Segment[] = [];
  project.shots.forEach((shot, shotIndex) => {
    const start = shotIndex === 0 ? 0 : frameOf(shot.startSec);
    const end = shotIndex === project.shots.length - 1 ? total : frameOf(shot.endSec);
    const cuts = new Set<number>([start, end]);
    for (const l of lyrics) {
      for (const f of [l.startFrame, l.endFrame]) if (f > start && f < end) cuts.add(f);
    }
    const sorted = [...cuts].sort((a, b) => a - b);
    for (let i = 0; i + 1 < sorted.length; i += 1) {
      const a = sorted[i] as number;
      const b = sorted[i + 1] as number;
      const active = lyrics.find((l) => a >= l.startFrame && a < l.endFrame);
      segments.push({ shotId: shot.id, shotIndex, startFrame: a, endFrame: b, lyric: active?.text, lyricIndex: active?.index });
    }
  });
  return segments;
}

export function beatFlashFrames(project: MusicVideoProject): { frame: number; bar: boolean }[] {
  const total = totalFrames(project);
  return project.analysis.beats
    .map((beat, index) => ({ frame: frameOf(beat), bar: index % 4 === 0 }))
    .filter((flash) => flash.frame >= 0 && flash.frame + BEAT_FLASH_FRAMES <= total + BEAT_FLASH_FRAMES);
}

export function beatFlashLength(): number {
  return BEAT_FLASH_FRAMES;
}

function hexColor(rgb: readonly number[]): string {
  return `0x${rgb.map((v) => v.toString(16).padStart(2, "0")).join("")}`;
}

export async function renderProject(options: {
  readonly projectFile: string;
  readonly project: MusicVideoProject;
  readonly output: string;
  readonly width: number;
  readonly height: number;
}): Promise<RenderResult> {
  const { projectFile, project, output, width, height } = options;
  const audioFile = resolveProjectPath(projectFile, project.audio.path);
  const audioInfo = await probe(audioFile);
  const extension = extname(output).toLowerCase();
  if (![".mkv", ".mov", ".mp4"].includes(extension)) throw new Error("Output must end in .mkv, .mov or .mp4.");
  if (extension === ".mp4" && (audioInfo.audioCodec ?? "").startsWith("pcm")) {
    throw new Error("PCM audio cannot be stream-copied into .mp4 without changing it; use .mkv or .mov.");
  }
  const work = await mkdtemp(join(tmpdir(), "orvlet-mv-"));
  try {
    const segments = planSegments(project);
    const files: string[] = [];
    const strip = stripHeight(height);
    for (const [index, segment] of segments.entries()) {
      const shot = project.shots[segment.shotIndex];
      if (shot === undefined) continue;
      const overlay = join(work, `overlay-${index}.png`);
      const placeholder = shot.visual.kind === "placeholder";
      await writeFile(
        overlay,
        overlayPng({
          width,
          height,
          label: `${shot.id.toUpperCase()}${placeholder ? " PLACEHOLDER" : ""} ${shot.alignment.toUpperCase()}`,
          lyric: segment.lyric,
          lyricIndex: segment.lyricIndex,
        }),
      );
      const segmentFile = join(work, `segment-${String(index).padStart(4, "0")}.mp4`);
      const frames = segment.endFrame - segment.startFrame;
      const inputs: string[] = [];
      const fit = `scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1,fps=${RENDER_FPS}`;
      if (placeholder) {
        const rgb = PALETTE[segment.shotIndex % PALETTE.length] as readonly number[];
        inputs.push("-f", "lavfi", "-i", `color=c=${hexColor(rgb)}:s=${width}x${height}:r=${RENDER_FPS}`);
      } else {
        const visualPath = shot.visual.path === undefined ? undefined : resolveProjectPath(projectFile, shot.visual.path);
        if (visualPath === undefined) throw new Error(`Shot ${shot.id} has no visual file.`);
        if (shot.visual.kind === "clip") inputs.push("-stream_loop", "-1", "-i", visualPath);
        else inputs.push("-loop", "1", "-framerate", String(RENDER_FPS), "-i", visualPath);
      }
      await runTool("ffmpeg", [
        "-v", "error", "-y", ...inputs,
        "-loop", "1", "-framerate", String(RENDER_FPS), "-i", overlay,
        "-filter_complex", `[0:v]${fit}[b];[b][1:v]overlay=0:0:format=auto,format=yuv420p[v]`,
        "-map", "[v]", "-frames:v", String(frames), "-r", String(RENDER_FPS),
        "-c:v", "libx264", "-preset", "veryfast", "-crf", "18", "-g", String(RENDER_FPS), "-an", segmentFile,
      ]);
      files.push(segmentFile);
    }
    const list = join(work, "list.txt");
    await writeFile(list, files.map((f) => `file '${f.replaceAll("'", "'\\''")}'`).join("\n"));
    const joined = join(work, "joined.mp4");
    await runTool("ffmpeg", ["-v", "error", "-y", "-f", "concat", "-safe", "0", "-i", list, "-c", "copy", joined]);

    const flashes = beatFlashFrames(project);
    const white = flashes.filter((f) => !f.bar);
    const yellow = flashes.filter((f) => f.bar);
    const enable = (set: { frame: number }[]) =>
      set.map((f) => `between(n,${f.frame},${f.frame + BEAT_FLASH_FRAMES - 1})`).join("+");
    const chain: string[] = [];
    let label = "0:v";
    // ffmpeg's expression parser fails on one long sum, so each filter takes at most 16 flash windows.
    const box = (set: { frame: number }[], color: string, name: string) => {
      for (let start = 0; start < set.length; start += 16) {
        const part = `${name}${start / 16}`;
        chain.push(`[${label}]drawbox=x=0:y=0:w=iw:h=${strip}:color=${color}:t=fill:enable='${enable(set.slice(start, start + 16))}'[${part}]`);
        label = part;
      }
    };
    box(white, "white", "w");
    box(yellow, "yellow", "y");
    await mkdir(join(output, ".."), { recursive: true });
    const args = ["-v", "error", "-y", "-i", joined, "-i", audioFile];
    if (chain.length > 0) {
      args.push("-filter_complex", chain.join(";"), "-map", `[${label}]`);
    } else args.push("-map", "0:v");
    args.push("-map", "1:a:0", "-c:v", "libx264", "-preset", "veryfast", "-crf", "18", "-pix_fmt", "yuv420p", "-r", String(RENDER_FPS), "-c:a", "copy", output);
    await runTool("ffmpeg", args);

    const identity = await compareAudioIdentity(audioFile, output);
    const sourceAudioSha256 = identity.method === "decoded-samples" ? identity.sourceDecodedSha256 : identity.sourcePacketSha256;
    const exportAudioSha256 = identity.method === "decoded-samples" ? identity.exportDecodedSha256 : identity.exportPacketSha256;
    return {
      output,
      width,
      height,
      fps: RENDER_FPS,
      frames: totalFrames(project),
      segments: segments.length,
      beatFlashes: flashes.length,
      sourceAudioSha256,
      exportAudioSha256,
      audioUnchanged: identity.identical,
      audioCompare: identity.method,
    };
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}
