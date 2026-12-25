// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Reproducible export of a movie project (specs/movie-projects.md, "Reproducible export").
import { createHash } from "node:crypto";
import { rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { activeRevision, allShots, type MovieProject } from "@orvlet/shared/movie-project";
import { buildSrt, deriveTimeline, timelineHashInput, type MovieExportReport } from "@orvlet/shared/movie-project-timeline";
import { containedDir, readContainedFile, writeContainedAtomically } from "../artifacts/designSystemFiles.js";
import { ffmpegVersion, probeMedia, run, sha256OfFile, throwIfCancelled, type MovieTools } from "./movieMedia.js";

export interface ExportInputs {
  folder: string;
  movie: MovieProject;
  tools: MovieTools;
  gapPolicy: "refuse" | "black";
  currentReferenceHashes: Record<string, string>;
  /** Aborted when the user cancels; ffmpeg is stopped and no partial file is kept. */
  signal?: AbortSignal;
}

const SAMPLE_RATE = 48_000;

function filterNumber(value: number): string {
  return String(Math.round(value * 1_000_000) / 1_000_000);
}

export async function exportMovie(inputs: ExportInputs): Promise<MovieExportReport> {
  const { folder, movie, tools, gapPolicy, signal } = inputs;
  throwIfCancelled(signal);
  const timeline = deriveTimeline(movie, { currentReferenceHashes: inputs.currentReferenceHashes });
  if (timeline.shots.length === 0) throw new Error("Add at least one shot before exporting.");
  const missing = timeline.shots.filter((shot) => shot.state !== "ready");
  if (missing.length > 0 && gapPolicy === "refuse") {
    throw new Error(
      `Export refused: ${missing.length} shot${missing.length === 1 ? " has" : "s have"} no clip (${missing
        .map((shot) => `${shot.title} ${shot.state === "failed" ? "failed" : "is a gap"}`)
        .join("; ")}). Fill them or export with black gaps.`,
    );
  }
  const { output } = movie;
  const fps = output.fps;
  const frames = timeline.shots.map((shot) => Math.max(1, Math.round(shot.durationSeconds * fps)));
  const totalFrames = frames.reduce((sum, count) => sum + count, 0);
  const totalSeconds = totalFrames / fps;

  const timelineHash = createHash("sha256").update(timelineHashInput(movie, gapPolicy)).digest("hex");
  const stem = `${movie.id}-${timelineHash.slice(0, 12)}`;
  const outputPath = `exports/${stem}.mp4`;
  const srtPath = `exports/${stem}.srt`;
  const reportPath = `exports/${stem}.report.json`;
  const exportsDir = await containedDir(folder, ["exports"]);

  const verify = async (relative: string) => {
    const info = await probeMedia(tools, join(folder, relative));
    const tolerance = 1.5 / fps + 0.04;
    return {
      ok:
        info.hasVideo &&
        info.width === output.width &&
        info.height === output.height &&
        Math.abs(info.fps - fps) < 0.01 &&
        Math.abs(info.durationSeconds - totalSeconds) <= tolerance,
      hasVideo: info.hasVideo,
      hasAudio: info.hasAudio,
      hasSubtitles: info.hasSubtitles,
      width: info.width,
      height: info.height,
      fps: Math.round(info.fps * 1000) / 1000,
      durationSeconds: Math.round(info.durationSeconds * 1000) / 1000,
    };
  };

  // An unchanged timeline reuses the finished file.
  const previousReport = await readContainedFile(folder, reportPath).catch(() => null);
  if (previousReport) {
    try {
      const previous = JSON.parse(previousReport.toString("utf8")) as MovieExportReport;
      const existing = await stat(join(folder, outputPath)).catch(() => null);
      if (existing?.isFile() && (await sha256OfFile(join(folder, outputPath))) === previous.sha256) {
        const verification = await verify(outputPath);
        if (verification.ok) return { ...previous, reused: true, verification };
      }
    } catch {
      // a damaged report is rebuilt below
    }
  }

  const srt = buildSrt(timeline);
  // An SRT this export creates is removed again unless the export finishes, so a cancelled or failed
  // export keeps no partial output (specs/movie-projects.md).
  const srtExisted = srt ? Boolean(await stat(join(folder, srtPath)).catch(() => null)) : false;
  if (srt) await writeContainedAtomically(folder, srtPath, srt);
  let finished = false;

  const inputArgs: string[] = [];
  const filters: string[] = [];
  const concatInputs: string[] = [];
  const reportShots: MovieExportReport["shots"] = [];
  let inputIndex = 0;
  for (const [index, entry] of timeline.shots.entries()) {
    const shot = allShots(movie)[index]!.shot;
    const revision = activeRevision(shot);
    const count = frames[index]!;
    const samples = Math.round((count / fps) * SAMPLE_RATE);
    const seconds = filterNumber(count / fps);
    if (revision && entry.state === "ready") {
      inputArgs.push("-i", revision.path);
      const k = inputIndex++;
      filters.push(
        `[${k}:v:0]fps=${fps},scale=${output.width}:${output.height}:force_original_aspect_ratio=decrease,` +
          `pad=${output.width}:${output.height}:(ow-iw)/2:(oh-ih)/2:black,setsar=1,` +
          `tpad=stop_mode=clone:stop_duration=${filterNumber(count / fps + 1)},trim=end_frame=${count},setpts=PTS-STARTPTS,format=yuv420p[v${index}]`,
      );
      if (revision.probe.hasAudio)
        filters.push(
          `[${k}:a:0]aresample=${SAMPLE_RATE},aformat=channel_layouts=stereo,apad=whole_len=${samples},atrim=end_sample=${samples},asetpts=PTS-STARTPTS[a${index}]`,
        );
      else
        filters.push(
          `anullsrc=r=${SAMPLE_RATE}:cl=stereo,atrim=end_sample=${samples},asetpts=PTS-STARTPTS[a${index}]`,
        );
      reportShots.push({
        shotId: entry.shotId, title: entry.title, state: entry.state,
        startSeconds: entry.startSeconds, endSeconds: entry.endSeconds, conform: entry.conform,
      });
    } else {
      filters.push(
        `color=c=black:s=${output.width}x${output.height}:r=${fps}:d=${seconds},trim=end_frame=${count},setsar=1,format=yuv420p[v${index}]`,
        `anullsrc=r=${SAMPLE_RATE}:cl=stereo,atrim=end_sample=${samples},asetpts=PTS-STARTPTS[a${index}]`,
      );
      reportShots.push({
        shotId: entry.shotId, title: entry.title, state: entry.state,
        startSeconds: entry.startSeconds, endSeconds: entry.endSeconds, conform: [], gapFilled: true,
      });
    }
    if (shot.narration) {
      // Generated narration is mixed over the clip's own audio and cut at the end of the slot.
      inputArgs.push("-i", shot.narration.path);
      const n = inputIndex++;
      filters.push(
        `[${n}:a:0]aresample=${SAMPLE_RATE},aformat=channel_layouts=stereo,atrim=end_sample=${samples},apad=whole_len=${samples},asetpts=PTS-STARTPTS[n${index}]`,
        `[a${index}][n${index}]amix=inputs=2:duration=first:normalize=0[am${index}]`,
      );
      concatInputs.push(`[v${index}][am${index}]`);
    } else concatInputs.push(`[v${index}][a${index}]`);
  }
  filters.push(`${concatInputs.join("")}concat=n=${timeline.shots.length}:v=1:a=1[vc][ac]`);
  let audioLabel = "[ac]";
  if (movie.soundtrack) {
    inputArgs.push("-i", movie.soundtrack.path);
    const k = inputIndex++;
    const total = Math.round(totalSeconds * SAMPLE_RATE);
    filters.push(
      `[${k}:a:0]aresample=${SAMPLE_RATE},aformat=channel_layouts=stereo,volume=${movie.soundtrack.gainDb}dB,atrim=end_sample=${total},apad=whole_len=${total}[bg]`,
      `[ac][bg]amix=inputs=2:duration=first:normalize=0[aout]`,
    );
    audioLabel = "[aout]";
  }
  const args = [
    "-hide_banner", "-loglevel", "error", "-y",
    ...inputArgs,
    ...(srt ? ["-i", srtPath] : []),
    "-filter_complex", filters.join(";"),
    "-map", "[vc]", "-map", audioLabel,
    ...(srt ? ["-map", `${inputIndex}:0`, "-c:s", "mov_text"] : []),
    "-r", String(fps),
    "-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-pix_fmt", "yuv420p",
    "-x264-params", "threads=1:lookahead-threads=1:sliced-threads=0",
    "-c:a", "aac", "-b:a", "160k", "-ar", String(SAMPLE_RATE), "-ac", "2",
    "-map_metadata", "-1", "-fflags", "+bitexact", "-flags:v", "+bitexact", "-flags:a", "+bitexact",
    "-threads", "1", "-filter_threads", "1", "-filter_complex_threads", "1",
    "-movflags", "+faststart",
    `exports/.${stem}.tmp.mp4`,
  ];
  const tempRelative = `exports/.${stem}.tmp.mp4`;
  try {
    await run(tools.ffmpeg, args, { timeoutMs: 15 * 60_000, cwd: folder, ...(signal ? { signal } : {}) });
    const verification = await verify(tempRelative);
    if (!verification.ok) {
      throw new Error(
        `Export verification failed: the file is ${verification.width}x${verification.height} at ${verification.fps} fps for ${verification.durationSeconds} s; expected ${output.width}x${output.height} at ${fps} fps for ${totalSeconds.toFixed(3)} s.`,
      );
    }
    await rename(join(exportsDir, `.${stem}.tmp.mp4`), join(exportsDir, `${stem}.mp4`));
    const sha256 = await sha256OfFile(join(folder, outputPath));
    const bytes = (await stat(join(folder, outputPath))).size;
    const report: MovieExportReport = {
      movieId: movie.id,
      timelineHash,
      outputPath,
      srtPath: srt ? srtPath : "",
      reportPath,
      sha256,
      bytes,
      totalSeconds,
      reused: false,
      gapPolicy,
      ffmpeg: await ffmpegVersion(tools),
      args,
      shots: reportShots,
      verification,
      warnings: timeline.warnings,
    };
    await writeContainedAtomically(folder, reportPath, `${JSON.stringify(report, null, 2)}\n`);
    finished = true;
    return report;
  } finally {
    await rm(join(exportsDir, `.${stem}.tmp.mp4`), { force: true });
    if (srt && !finished && !srtExisted) await rm(join(folder, srtPath), { force: true });
  }
}
