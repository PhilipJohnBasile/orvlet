// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import {
  activeRevision,
  allShots,
  type MovieOutput,
  type MovieProject,
  type MovieRevision,
  type MovieShot,
} from "./movie-project.js";

// ---------------------------------------------------------------------------------------------
// Timeline

export type MovieConformAction =
  | { kind: "trim"; fromSeconds: number; toSeconds: number }
  | { kind: "pad"; fromSeconds: number; toSeconds: number }
  | { kind: "fps"; from: number; to: number }
  | { kind: "scale"; from: { width: number; height: number }; to: { width: number; height: number } }
  | { kind: "silence" };

export interface MovieTimelineShot {
  shotId: string;
  sceneId: string;
  index: number;
  title: string;
  startSeconds: number;
  endSeconds: number;
  durationSeconds: number;
  /** `ready` has an active clip; `gap` has none; `failed` has none and a failure record. */
  state: "ready" | "gap" | "failed";
  revisionId?: string;
  caption?: string;
  /** Seconds of generated narration laid over the shot (see `narration-overrun`). */
  narrationSeconds?: number;
  conform: MovieConformAction[];
}

export interface MovieWarning {
  kind: "stale-reference" | "possible-drift" | "missing-reference" | "reference-on-imported" | "failed-shot" | "gap" | "narration-overrun";
  shotId: string;
  message: string;
}

export interface MovieTimeline {
  shots: MovieTimelineShot[];
  scenes: Array<{ sceneId: string; startSeconds: number; endSeconds: number }>;
  totalSeconds: number;
  ready: number;
  gaps: number;
  failed: number;
  /** True when the movie is longer than `maxClipSeconds` (the longest clip any route can make). */
  exceedsSingleClip: boolean;
  warnings: MovieWarning[];
}

const EPSILON = 0.0005;

/** Conform actions needed to place a revision's clip into its slot and the movie's output. */
export function conformActions(shot: MovieShot, revision: MovieRevision, output: MovieOutput): MovieConformAction[] {
  const actions: MovieConformAction[] = [];
  const clip = revision.probe.durationSeconds;
  if (clip > shot.durationSeconds + EPSILON)
    actions.push({ kind: "trim", fromSeconds: round3(clip), toSeconds: shot.durationSeconds });
  else if (clip < shot.durationSeconds - EPSILON)
    actions.push({ kind: "pad", fromSeconds: round3(clip), toSeconds: shot.durationSeconds });
  if (Math.abs(revision.probe.fps - output.fps) > 0.01)
    actions.push({ kind: "fps", from: round3(revision.probe.fps), to: output.fps });
  if (revision.probe.width !== output.width || revision.probe.height !== output.height)
    actions.push({
      kind: "scale",
      from: { width: revision.probe.width, height: revision.probe.height },
      to: { width: output.width, height: output.height },
    });
  if (!revision.probe.hasAudio) actions.push({ kind: "silence" });
  return actions;
}

function round3(value: number): number {
  return Math.round(value * 1000) / 1000;
}

/**
 * @param currentReferenceHashes hashes of the reference files now on disk (a missing file is
 *   absent); omit to skip the stale/missing checks.
 */
export function deriveTimeline(
  movie: MovieProject,
  options: { maxClipSeconds?: number; currentReferenceHashes?: Record<string, string> } = {},
): MovieTimeline {
  const shots: MovieTimelineShot[] = [];
  const scenes: MovieTimeline["scenes"] = [];
  const warnings: MovieWarning[] = [];
  let cursor = 0;
  for (const scene of movie.scenes) {
    const sceneStart = cursor;
    const seenInScene = new Map<string, MovieShot>();
    for (const shot of scene.shots) {
      const revision = activeRevision(shot);
      const state: MovieTimelineShot["state"] = revision ? "ready" : shot.lastFailure ? "failed" : "gap";
      const start = round3(cursor);
      cursor = round3(cursor + shot.durationSeconds);
      shots.push({
        shotId: shot.id,
        sceneId: scene.id,
        index: shots.length,
        title: shot.title,
        startSeconds: start,
        endSeconds: cursor,
        durationSeconds: shot.durationSeconds,
        state,
        ...(revision ? { revisionId: revision.id } : {}),
        ...(shot.caption ? { caption: shot.caption } : {}),
        ...(shot.narration ? { narrationSeconds: round3(shot.narration.durationSeconds) } : {}),
        conform: revision ? conformActions(shot, revision, movie.output) : [],
      });
      if (shot.narration && shot.narration.durationSeconds > shot.durationSeconds + EPSILON)
        warnings.push({
          kind: "narration-overrun",
          shotId: shot.id,
          message: `${shot.title}: the narration lasts ${round3(shot.narration.durationSeconds)} s but the shot ${shot.durationSeconds} s; the end is cut off. Lengthen the shot or shorten the text.`,
        });
      if (!revision) {
        warnings.push(
          shot.lastFailure
            ? { kind: "failed-shot", shotId: shot.id, message: `${shot.title}: generation failed (${shot.lastFailure.reason}).` }
            : { kind: "gap", shotId: shot.id, message: `${shot.title} has no clip yet.` },
        );
      } else {
        const hashes = options.currentReferenceHashes;
        for (const referenceId of shot.referenceIds) {
          const reference = movie.references.find((candidate) => candidate.id === referenceId);
          if (!reference) continue;
          if (revision.kind === "imported") {
            warnings.push({
              kind: "reference-on-imported",
              shotId: shot.id,
              message: `${shot.title}: ${reference.name} is attached to an imported clip, so it is only a note.`,
            });
            continue;
          }
          if (hashes) {
            const current = hashes[referenceId];
            if (current === undefined)
              warnings.push({
                kind: "missing-reference",
                shotId: shot.id,
                message: `${shot.title}: the file for ${reference.name} is missing.`,
              });
            else if (revision.referenceHashes[referenceId] !== current)
              warnings.push({
                kind: "stale-reference",
                shotId: shot.id,
                message: `${shot.title}: ${reference.name} changed since this clip was generated.`,
              });
          }
        }
      }
      // Drift: a reference used earlier in the scene and absent now.
      for (const [referenceId, earlier] of seenInScene) {
        if (!shot.referenceIds.includes(referenceId)) {
          const reference = movie.references.find((candidate) => candidate.id === referenceId);
          if (reference && reference.kind === "character")
            warnings.push({
              kind: "possible-drift",
              shotId: shot.id,
              message: `${shot.title}: ${reference.name} appears in ${earlier.title} of this scene but is not attached here; the character may drift.`,
            });
        }
      }
      for (const referenceId of shot.referenceIds) if (!seenInScene.has(referenceId)) seenInScene.set(referenceId, shot);
    }
    scenes.push({ sceneId: scene.id, startSeconds: round3(sceneStart), endSeconds: round3(cursor) });
  }
  const total = round3(cursor);
  return {
    shots,
    scenes,
    totalSeconds: total,
    ready: shots.filter((shot) => shot.state === "ready").length,
    gaps: shots.filter((shot) => shot.state === "gap").length,
    failed: shots.filter((shot) => shot.state === "failed").length,
    exceedsSingleClip: options.maxClipSeconds !== undefined && total > options.maxClipSeconds + EPSILON,
    warnings,
  };
}

/** Text the services hash into the timeline hash: everything that changes the exported file. */
export function timelineHashInput(movie: MovieProject, gapPolicy: "refuse" | "black"): string {
  const parts: unknown[] = [
    "orvlet-movie-timeline-v1",
    movie.output,
    gapPolicy,
    movie.soundtrack ? [movie.soundtrack.sha256, movie.soundtrack.gainDb] : null,
  ];
  for (const { shot } of allShots(movie)) {
    const revision = activeRevision(shot);
    parts.push([shot.durationSeconds, revision ? revision.sha256 : null, shot.caption ?? "", shot.narration ? shot.narration.sha256 : null]);
  }
  return JSON.stringify(parts);
}

// ---------------------------------------------------------------------------------------------
// Captions

function srtTime(seconds: number): string {
  const total = Math.max(0, Math.round(seconds * 1000));
  const ms = total % 1000;
  const s = Math.floor(total / 1000) % 60;
  const m = Math.floor(total / 60000) % 60;
  const h = Math.floor(total / 3600000);
  const pad = (value: number, width = 2) => String(value).padStart(width, "0");
  return `${pad(h)}:${pad(m)}:${pad(s)},${pad(ms, 3)}`;
}

/** SubRip text for the shots that have a caption; each cue spans its shot's slot. */
export function buildSrt(timeline: Pick<MovieTimeline, "shots">): string {
  const cues = timeline.shots.filter((shot) => shot.caption && shot.state !== "failed");
  return (
    cues
      .map(
        (shot, index) =>
          `${index + 1}\n${srtTime(shot.startSeconds)} --> ${srtTime(shot.endSeconds)}\n${(shot.caption ?? "").replace(/\r?\n+/g, "\n")}\n`,
      )
      .join("\n")
  );
}

// ---------------------------------------------------------------------------------------------
// Summaries returned to the interface

export interface MovieSummary {
  id: string;
  title: string;
  rev: number;
  updatedAt: string;
  shots: number;
  totalSeconds: number;
  /** Set when `movie.json` exists but is not a valid project; it is never rewritten. */
  invalid?: string;
}

export interface MovieRouteInfo {
  id: string;
  label: string;
  kind: "local" | "external";
  maxClipSeconds: number;
  available: boolean;
  reason?: string;
  /** Plain statement shown in the interface, for example that the route is not a model. */
  note: string;
  /** What the route's clips are conditioned on, as declared by the route (not measured). */
  traits?: {
    /** The route runs a generative video model that can move objects, not only the camera. */
    videoModel: boolean;
    /** A shot's image references are given to the model (image-to-video first frame or edit). */
    referenceImages: boolean;
    /** The clips carry audio the route generated. */
    audio: boolean;
  };
  /** The model the route runs, when it names one. */
  model?: string;
  /** Set for a route read from the user's route file (`movie-routes/v1/routes.json`). */
  configured?: boolean;
}

export interface MovieExportReport {
  movieId: string;
  timelineHash: string;
  outputPath: string;
  srtPath: string;
  reportPath: string;
  sha256: string;
  bytes: number;
  totalSeconds: number;
  /** True when the unchanged timeline's existing file was reused without encoding. */
  reused: boolean;
  gapPolicy: "refuse" | "black";
  ffmpeg: string;
  args: string[];
  shots: Array<{
    shotId: string;
    title: string;
    state: MovieTimelineShot["state"];
    startSeconds: number;
    endSeconds: number;
    conform: MovieConformAction[];
    gapFilled?: boolean;
  }>;
  verification: {
    ok: boolean;
    hasVideo: boolean;
    hasAudio: boolean;
    hasSubtitles: boolean;
    width: number;
    height: number;
    fps: number;
    durationSeconds: number;
  };
  warnings: MovieWarning[];
}

export interface MovieDetail {
  movie: MovieProject;
  timeline: MovieTimeline;
  /** Routes the interface offers. */
  routes: MovieRouteInfo[];
  exports: Array<{ timelineHash: string; outputPath: string; current: boolean; sha256: string }>;
  /** Why the user's route file was not used (it is never rewritten); absent when it loaded or does not exist. */
  routeConfigProblem?: string;
  /** True when this Host can generate narration (an Orvlet Engine is available). */
  narrationAvailable?: boolean;
}
