// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import {
  MOVIE_ID_PATTERN,
  MOVIE_LIMITS,
  MOVIE_REFERENCE_KINDS,
  allShots,
  findShot,
  movieOutputSchema,
  type MovieOutput,
  type MovieProject,
  type MovieReference,
} from "./movie-project.js";

// ---------------------------------------------------------------------------------------------
// Edits

export type MovieEdit =
  | { type: "setTitle"; title: string }
  | { type: "setScript"; script: string }
  | { type: "setOutput"; output: MovieOutput }
  | { type: "addScene"; id: string; title: string; summary?: string }
  | { type: "updateScene"; sceneId: string; title?: string; summary?: string }
  | { type: "removeScene"; sceneId: string }
  | { type: "moveScene"; sceneId: string; toIndex: number }
  | { type: "addShot"; id: string; sceneId: string; title: string; prompt?: string; durationSeconds: number; caption?: string }
  | {
      type: "updateShot";
      shotId: string;
      title?: string;
      prompt?: string;
      durationSeconds?: number;
      caption?: string | null;
      referenceIds?: string[];
    }
  | { type: "removeShot"; shotId: string }
  | { type: "moveShot"; shotId: string; toSceneId: string; toIndex: number }
  | { type: "selectRevision"; shotId: string; revisionId: string }
  | { type: "clearNarration"; shotId: string }
  | { type: "updateReference"; referenceId: string; name?: string; kind?: MovieReference["kind"]; note?: string }
  | { type: "removeReference"; referenceId: string }
  | { type: "setSoundtrackGain"; gainDb: number }
  | { type: "clearSoundtrack" };

export class MovieEditError extends Error {}

function fail(message: string): never {
  throw new MovieEditError(message);
}

function clone<T>(value: T): T {
  return structuredClone(value);
}

function idTaken(movie: MovieProject, id: string): boolean {
  return (
    movie.scenes.some((scene) => scene.id === id || scene.shots.some((shot) => shot.id === id)) ||
    movie.references.some((reference) => reference.id === id)
  );
}

function clampIndex(index: number, length: number): number {
  return Math.max(0, Math.min(length, Math.trunc(Number.isFinite(index) ? index : length)));
}

/** Applies one edit to a copy of the project; throws `MovieEditError` for a refused edit. */
export function applyMovieEdit(movie: MovieProject, edit: MovieEdit): MovieProject {
  const next = clone(movie);
  switch (edit.type) {
    case "setTitle": {
      const title = edit.title.trim();
      if (!title || title.length > MOVIE_LIMITS.titleMaxChars) fail("The title must be 1 to 120 characters.");
      next.title = title;
      break;
    }
    case "setScript":
      if (edit.script.length > MOVIE_LIMITS.scriptMaxChars) fail("The script is too long.");
      next.script = edit.script;
      break;
    case "setOutput": {
      const parsed = movieOutputSchema.safeParse(edit.output);
      if (!parsed.success) fail("Output size must be even, 64 to 3840 pixels, and the frame rate 1 to 120.");
      next.output = parsed.data;
      break;
    }
    case "addScene": {
      if (next.scenes.length >= MOVIE_LIMITS.maxScenes) fail("A movie has at most 50 scenes.");
      if (!MOVIE_ID_PATTERN.test(edit.id) || idTaken(next, edit.id)) fail("That scene id is not usable.");
      next.scenes.push({ id: edit.id, title: edit.title.trim().slice(0, 120) || "Scene", summary: edit.summary ?? "", shots: [] });
      break;
    }
    case "updateScene": {
      const scene = next.scenes.find((candidate) => candidate.id === edit.sceneId) ?? fail("No such scene.");
      if (edit.title !== undefined) scene.title = edit.title.trim().slice(0, 120) || scene.title;
      if (edit.summary !== undefined) scene.summary = edit.summary.slice(0, 1000);
      break;
    }
    case "removeScene": {
      const index = next.scenes.findIndex((scene) => scene.id === edit.sceneId);
      if (index < 0) fail("No such scene.");
      next.scenes.splice(index, 1);
      break;
    }
    case "moveScene": {
      const from = next.scenes.findIndex((scene) => scene.id === edit.sceneId);
      if (from < 0) fail("No such scene.");
      const [scene] = next.scenes.splice(from, 1);
      next.scenes.splice(clampIndex(edit.toIndex, next.scenes.length), 0, scene!);
      break;
    }
    case "addShot": {
      const scene = next.scenes.find((candidate) => candidate.id === edit.sceneId) ?? fail("No such scene.");
      if (scene.shots.length >= MOVIE_LIMITS.maxShotsPerScene) fail("A scene has at most 40 shots.");
      if (allShots(next).length >= MOVIE_LIMITS.maxShots) fail("A movie has at most 400 shots.");
      if (!MOVIE_ID_PATTERN.test(edit.id) || idTaken(next, edit.id)) fail("That shot id is not usable.");
      assertDuration(edit.durationSeconds);
      if (edit.caption !== undefined && edit.caption.length > MOVIE_LIMITS.captionMaxChars)
        fail("A caption has at most 300 characters.");
      scene.shots.push({
        id: edit.id,
        title: edit.title.trim().slice(0, 120) || "Shot",
        prompt: (edit.prompt ?? "").slice(0, MOVIE_LIMITS.promptMaxChars),
        durationSeconds: edit.durationSeconds,
        ...(edit.caption?.trim() ? { caption: edit.caption } : {}),
        referenceIds: [],
        revisions: [],
      });
      break;
    }
    case "updateShot": {
      const found = findShot(next, edit.shotId) ?? fail("No such shot.");
      const { shot } = found;
      if (edit.title !== undefined) shot.title = edit.title.trim().slice(0, 120) || shot.title;
      if (edit.prompt !== undefined) shot.prompt = edit.prompt.slice(0, MOVIE_LIMITS.promptMaxChars);
      if (edit.durationSeconds !== undefined) {
        assertDuration(edit.durationSeconds);
        shot.durationSeconds = edit.durationSeconds;
      }
      if (edit.caption !== undefined) {
        if (edit.caption === null || edit.caption.trim() === "") delete shot.caption;
        else if (edit.caption.length > MOVIE_LIMITS.captionMaxChars) fail("A caption has at most 300 characters.");
        else shot.caption = edit.caption;
      }
      if (edit.referenceIds !== undefined) {
        const known = new Set(next.references.map((reference) => reference.id));
        const unique = [...new Set(edit.referenceIds)];
        if (unique.length > 20) fail("A shot has at most 20 references.");
        if (unique.some((id) => !known.has(id))) fail("A reference does not exist in this movie.");
        shot.referenceIds = unique;
      }
      break;
    }
    case "removeShot": {
      const found = findShot(next, edit.shotId) ?? fail("No such shot.");
      found.scene.shots = found.scene.shots.filter((shot) => shot.id !== edit.shotId);
      break;
    }
    case "moveShot": {
      const found = findShot(next, edit.shotId) ?? fail("No such shot.");
      const target = next.scenes.find((scene) => scene.id === edit.toSceneId) ?? fail("No such scene.");
      if (target !== found.scene && target.shots.length >= MOVIE_LIMITS.maxShotsPerScene)
        fail("A scene has at most 40 shots.");
      found.scene.shots = found.scene.shots.filter((shot) => shot.id !== edit.shotId);
      target.shots.splice(clampIndex(edit.toIndex, target.shots.length), 0, found.shot);
      break;
    }
    case "selectRevision": {
      const { shot } = findShot(next, edit.shotId) ?? fail("No such shot.");
      if (!shot.revisions.some((revision) => revision.id === edit.revisionId)) fail("No such revision.");
      shot.activeRevisionId = edit.revisionId;
      break;
    }
    case "clearNarration": {
      const { shot } = findShot(next, edit.shotId) ?? fail("No such shot.");
      delete shot.narration;
      break;
    }
    case "updateReference": {
      const reference = next.references.find((candidate) => candidate.id === edit.referenceId) ?? fail("No such reference.");
      if (edit.name !== undefined) reference.name = edit.name.trim().slice(0, 120) || reference.name;
      if (edit.kind !== undefined) {
        if (!MOVIE_REFERENCE_KINDS.includes(edit.kind)) fail("Unknown reference kind.");
        reference.kind = edit.kind;
      }
      if (edit.note !== undefined) reference.note = edit.note.slice(0, 500);
      break;
    }
    case "removeReference": {
      if (!next.references.some((reference) => reference.id === edit.referenceId)) fail("No such reference.");
      next.references = next.references.filter((reference) => reference.id !== edit.referenceId);
      for (const { shot } of allShots(next)) shot.referenceIds = shot.referenceIds.filter((id) => id !== edit.referenceId);
      break;
    }
    case "setSoundtrackGain": {
      if (!next.soundtrack) fail("The movie has no soundtrack.");
      if (!(edit.gainDb >= -60 && edit.gainDb <= 12)) fail("Gain must be between -60 and 12 dB.");
      next.soundtrack.gainDb = edit.gainDb;
      break;
    }
    case "clearSoundtrack":
      delete next.soundtrack;
      break;
    default:
      fail("Unknown edit.");
  }
  return next;
}

function assertDuration(seconds: number): void {
  if (!(seconds >= MOVIE_LIMITS.minShotSeconds && seconds <= MOVIE_LIMITS.maxShotSeconds))
    fail("A shot lasts 0.5 to 60 seconds.");
}

