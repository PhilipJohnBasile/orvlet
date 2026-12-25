// Reopen and verify (specs/music-video-assembly.md "inspect"): file hashes, audio digest and, for a
// rendered video, the observed cuts, beat flashes and lyric markers against the plan.
import { access } from "node:fs/promises";
import { compareAudioIdentity, probe, runTool } from "./ffmpeg.js";
import { type MusicVideoProject, resolveProjectPath, sha256File } from "./project.js";
import { lyricStripLevel } from "./frames.js";
import { beatFlashFrames, beatFlashLength, lyricIntervals, RENDER_FPS, totalFrames } from "./render.js";

const SAMPLE_W = 64;
const SAMPLE_H = 36;
const CUT_THRESHOLD = 25;

export interface FileCheck {
  readonly role: string;
  readonly path: string;
  readonly status: "ok" | "missing" | "changed";
}

export interface EdgeComparison {
  readonly expected: number;
  readonly observed: number;
  readonly matched: number;
  readonly unmatchedExpected: number[];
  readonly unexpectedObserved: number[];
  readonly maxOffsetFrames: number;
}

export interface VideoInspection {
  readonly file: string;
  readonly width?: number | undefined;
  readonly height?: number | undefined;
  readonly fps?: number | undefined;
  readonly frames: number;
  readonly expectedFrames: number;
  readonly audioUnchanged: boolean;
  readonly beatFlashes: EdgeComparison;
  readonly lyricMarkers: EdgeComparison;
  readonly cuts: EdgeComparison & { readonly unobservable: number[] };
  readonly ok: boolean;
  readonly toleranceFrames: number;
}

export interface InspectReport {
  readonly files: FileCheck[];
  readonly filesOk: boolean;
  readonly shots: number;
  readonly warnings: string[];
  readonly video?: VideoInspection;
  readonly ok: boolean;
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function checkFile(role: string, projectFile: string, relative: string, expected: string | undefined): Promise<FileCheck> {
  const path = resolveProjectPath(projectFile, relative);
  if (!(await exists(path))) return { role, path: relative, status: "missing" };
  if (expected !== undefined && (await sha256File(path)) !== expected) return { role, path: relative, status: "changed" };
  return { role, path: relative, status: "ok" };
}

export function edgesOf(flags: readonly boolean[]): number[] {
  const edges: number[] = [];
  flags.forEach((on, index) => {
    if (on !== (index === 0 ? false : flags[index - 1])) edges.push(index);
  });
  return edges;
}

export function levelEdges(levels: readonly number[]): number[] {
  const edges: number[] = [];
  levels.forEach((level, index) => {
    if (level !== (index === 0 ? 0 : levels[index - 1])) edges.push(index);
  });
  return edges;
}

export function compareEdges(expected: readonly number[], observed: readonly number[], tolerance: number): EdgeComparison {
  const used = new Set<number>();
  const unmatchedExpected: number[] = [];
  let maxOffset = 0;
  let matched = 0;
  for (const e of expected) {
    let best: number | undefined;
    for (const [i, o] of observed.entries()) {
      if (used.has(i)) continue;
      if (Math.abs(o - e) <= tolerance && (best === undefined || Math.abs(o - e) < Math.abs((observed[best] as number) - e))) best = i;
    }
    if (best === undefined) unmatchedExpected.push(e);
    else {
      used.add(best);
      matched += 1;
      maxOffset = Math.max(maxOffset, Math.abs((observed[best] as number) - e));
    }
  }
  const unexpectedObserved = observed.filter((_, i) => !used.has(i));
  return { expected: expected.length, observed: observed.length, matched, unmatchedExpected, unexpectedObserved, maxOffsetFrames: maxOffset };
}

function expectedFlags(total: number, ranges: { start: number; end: number }[]): boolean[] {
  const flags = Array.from<boolean>({ length: total }).fill(false);
  for (const r of ranges) for (let f = Math.max(0, r.start); f < Math.min(total, r.end); f += 1) flags[f] = true;
  return flags;
}

export async function inspectVideo(project: MusicVideoProject, file: string, audioFile: string): Promise<VideoInspection> {
  const info = await probe(file);
  const identity = await compareAudioIdentity(audioFile, file);
  const { stdout } = await runTool("ffmpeg", [
    "-v", "error", "-i", file, "-an",
    "-vf", `scale=${SAMPLE_W}:${SAMPLE_H}:flags=area,format=gray`, "-f", "rawvideo", "-pix_fmt", "gray", "-",
  ]);
  const frameSize = SAMPLE_W * SAMPLE_H;
  const frames = Math.floor(stdout.length / frameSize);
  const rowMean = (frame: number, from: number, to: number): number => {
    let sum = 0;
    const base = frame * frameSize;
    for (let y = from; y <= to; y += 1) for (let x = 0; x < SAMPLE_W; x += 1) sum += stdout[base + y * SAMPLE_W + x] as number;
    return sum / ((to - from + 1) * SAMPLE_W);
  };
  const flash: boolean[] = [];
  const lyric: number[] = [];
  const cut: boolean[] = [];
  const cutStrength: number[] = [];
  for (let f = 0; f < frames; f += 1) {
    flash.push(rowMean(f, 0, 1) > 128);
    {
      const mean = rowMean(f, SAMPLE_H - 2, SAMPLE_H - 1);
      lyric.push(mean < 40 ? 0 : mean < 160 ? 1 : 2);
    }
    let diff = 0;
    if (f > 0) {
      for (let y = 7; y <= 18; y += 1) {
        for (let x = 0; x < SAMPLE_W; x += 1) {
          diff += Math.abs((stdout[f * frameSize + y * SAMPLE_W + x] as number) - (stdout[(f - 1) * frameSize + y * SAMPLE_W + x] as number));
        }
      }
      diff /= 12 * SAMPLE_W;
    }
    cutStrength.push(diff);
    cut.push(diff > CUT_THRESHOLD);
  }
  const total = totalFrames(project);
  const tolerance = 1;
  const flashLength = beatFlashLength();
  const expectedFlash = expectedFlags(
    total,
    beatFlashFrames(project).map((b) => ({ start: b.frame, end: b.frame + flashLength })),
  );
  const expectedLyric = Array.from<number>({ length: total }).fill(0);
  for (const l of lyricIntervals(project)) {
    for (let f = l.startFrame; f < Math.min(total, l.endFrame); f += 1) expectedLyric[f] = lyricStripLevel(l.index);
  }
  const beatFlashes = compareEdges(edgesOf(expectedFlash).filter((_, i) => i % 2 === 0), edgesOf(flash).filter((_, i) => i % 2 === 0), tolerance);
  const lyricMarkers = compareEdges(levelEdges(expectedLyric), levelEdges(lyric), tolerance);
  const plannedCuts = project.shots.slice(1).map((s) => Math.round(s.startSec * RENDER_FPS));
  const observedCuts = cut.flatMap((on, f) => (on ? [f] : []));
  const cutCompare = compareEdges(plannedCuts, observedCuts, tolerance);
  const unobservable = cutCompare.unmatchedExpected.filter((f) => {
    const around = [f - 1, f, f + 1].map((i) => cutStrength[i] ?? 0);
    return Math.max(...around) <= CUT_THRESHOLD;
  });
  const cuts = { ...cutCompare, unobservable };
  const wrongCuts = cutCompare.unmatchedExpected.length - unobservable.length;
  const ok =
    identity.identical &&
    Math.abs(frames - total) <= 1 &&
    beatFlashes.unmatchedExpected.length === 0 &&
    beatFlashes.unexpectedObserved.length === 0 &&
    lyricMarkers.unmatchedExpected.length === 0 &&
    lyricMarkers.unexpectedObserved.length === 0 &&
    wrongCuts === 0 &&
    cutCompare.unexpectedObserved.length === 0;
  return {
    file,
    width: info.width,
    height: info.height,
    fps: info.fps,
    frames,
    expectedFrames: total,
    audioUnchanged: identity.identical,
    beatFlashes,
    lyricMarkers,
    cuts,
    ok,
    toleranceFrames: tolerance,
  };
}

export async function inspectProject(projectFile: string, project: MusicVideoProject, videoFile: string | undefined): Promise<InspectReport> {
  const files: FileCheck[] = [await checkFile("audio", projectFile, project.audio.path, project.audio.sha256)];
  for (const shot of project.shots) {
    if (shot.visual.path !== undefined) files.push(await checkFile(`${shot.id} visual`, projectFile, shot.visual.path, shot.visual.sha256));
    if (shot.reference !== undefined) files.push(await checkFile(`${shot.id} reference`, projectFile, shot.reference.path, shot.reference.sha256));
  }
  const filesOk = files.every((f) => f.status === "ok");
  const warnings = [...project.analysis.warnings];
  if (project.lyrics.timing === "estimated") warnings.push("Lyric timing is estimated, not aligned to the audio.");
  if (project.lyrics.timing === "aligned" && (project.lyrics.alignment?.unalignedLineIds.length ?? 0) > 0) {
    warnings.push(`${project.lyrics.alignment?.unalignedLineIds.length} lyric line(s) were not heard by the alignment route and keep estimated timing.`);
  }
  if (project.shots.some((s) => s.alignment === "unaligned")) warnings.push("Some shots are not aligned to beats or lyrics.");
  warnings.push("Lip synchronization and audio-conditioned generation are unsupported; cuts accompany the soundtrack only.");
  if (project.export?.stale === true) warnings.push("The exported video is stale: a shot changed after the last render.");
  const target = videoFile ?? (project.export === undefined ? undefined : resolveProjectPath(projectFile, project.export.path));
  let video: VideoInspection | undefined;
  if (target !== undefined) {
    if (!(await exists(target))) {
      warnings.push(`The exported video ${target} is missing.`);
    } else if (files[0]?.status === "ok") {
      video = await inspectVideo(project, target, resolveProjectPath(projectFile, project.audio.path));
    }
  }
  const stale = project.export?.stale === true && videoFile === undefined;
  return {
    files,
    filesOk,
    shots: project.shots.length,
    warnings,
    ...(video === undefined ? {} : { video }),
    ok: filesOk && !stale && (target === undefined || (video?.ok ?? false)),
  };
}
