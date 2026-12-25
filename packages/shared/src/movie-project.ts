// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import { z } from "zod";

/**
 * Long movie projects (specs/movie-projects.md): the project schema, limits, pure edits, derived
 * timeline, captions, continuity warnings and the per-shot conform plan. Pure: no I/O, no hashing
 * (the services hash files and the timeline).
 */

export const MOVIE_LIMITS = {
  maxScenes: 50,
  maxShotsPerScene: 40,
  maxShots: 400,
  maxReferences: 100,
  maxRevisionsPerShot: 200,
  scriptMaxChars: 100_000,
  captionMaxChars: 300,
  narrationMaxChars: 1_000,
  promptMaxChars: 4_000,
  titleMaxChars: 120,
  minShotSeconds: 0.5,
  maxShotSeconds: 60,
  minDimension: 64,
  maxDimension: 3840,
  minFps: 1,
  maxFps: 120,
  importMaxBytes: 2 * 1024 * 1024 * 1024,
  importMaxSeconds: 600,
  referenceMaxBytes: 25 * 1024 * 1024,
  soundtrackMaxBytes: 500 * 1024 * 1024,
} as const;

export const MOVIES_FOLDER = "movies";
export const MOVIE_FILE = "movie.json";
export const MOVIE_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,39}$/;

const idField = z.string().regex(MOVIE_ID_PATTERN);
const sha256Field = z.string().regex(/^[0-9a-f]{64}$/);
const isoField = z.string().min(1).max(40);

export const movieProbeSchema = z.object({
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  fps: z.number().positive(),
  durationSeconds: z.number().nonnegative(),
  hasAudio: z.boolean(),
});
export type MovieProbe = z.infer<typeof movieProbeSchema>;

export const movieRevisionSchema = z.object({
  id: idField,
  createdAt: isoField,
  kind: z.enum(["imported", "generated"]),
  /** Path relative to the movie folder. */
  path: z.string().min(1).max(300),
  sha256: sha256Field,
  probe: movieProbeSchema,
  /** Imported: the original file name. */
  originalName: z.string().max(300).optional(),
  /** Generated: how it was made. */
  route: z.object({ id: z.string().max(80), label: z.string().max(160) }).optional(),
  prompt: z.string().max(MOVIE_LIMITS.promptMaxChars).optional(),
  seed: z.number().int().optional(),
  /** Reference id to the hash the file had when the clip was generated. */
  referenceHashes: z.record(idField, sha256Field).default({}),
});
export type MovieRevision = z.infer<typeof movieRevisionSchema>;

export const movieFailureSchema = z.object({
  at: isoField,
  routeId: z.string().max(80),
  reason: z.string().max(1000),
});
export type MovieFailure = z.infer<typeof movieFailureSchema>;

/**
 * Generated narration (spoken line) for a shot: text, the voice and model that spoke it, and the stored
 * audio file. It is generated speech laid over the shot, not lip-synced to any picture.
 */
export const movieNarrationSchema = z.object({
  text: z.string().min(1).max(MOVIE_LIMITS.narrationMaxChars),
  voice: z.string().min(1).max(200),
  model: z.enum(["apple-speech", "qwen3-tts-1.7b"]),
  /** Path relative to the movie folder. */
  path: z.string().min(1).max(300),
  sha256: sha256Field,
  durationSeconds: z.number().positive(),
  at: isoField,
});
export type MovieNarration = z.infer<typeof movieNarrationSchema>;

export const movieShotSchema = z.object({
  id: idField,
  title: z.string().max(MOVIE_LIMITS.titleMaxChars),
  prompt: z.string().max(MOVIE_LIMITS.promptMaxChars).default(""),
  durationSeconds: z.number().min(MOVIE_LIMITS.minShotSeconds).max(MOVIE_LIMITS.maxShotSeconds),
  caption: z.string().max(MOVIE_LIMITS.captionMaxChars).optional(),
  referenceIds: z.array(idField).max(20).default([]),
  revisions: z.array(movieRevisionSchema).max(MOVIE_LIMITS.maxRevisionsPerShot).default([]),
  activeRevisionId: idField.optional(),
  lastFailure: movieFailureSchema.optional(),
  narration: movieNarrationSchema.optional(),
});
export type MovieShot = z.infer<typeof movieShotSchema>;

export const movieSceneSchema = z.object({
  id: idField,
  title: z.string().max(MOVIE_LIMITS.titleMaxChars),
  summary: z.string().max(1000).default(""),
  shots: z.array(movieShotSchema).max(MOVIE_LIMITS.maxShotsPerScene),
});
export type MovieScene = z.infer<typeof movieSceneSchema>;

export const MOVIE_REFERENCE_KINDS = ["character", "place", "style", "other"] as const;
export const movieReferenceSchema = z.object({
  id: idField,
  name: z.string().min(1).max(MOVIE_LIMITS.titleMaxChars),
  kind: z.enum(MOVIE_REFERENCE_KINDS),
  path: z.string().min(1).max(300),
  sha256: sha256Field,
  note: z.string().max(500).default(""),
  /** `image` references can condition a generator; `text` notes are metadata only. */
  mediaKind: z.enum(["image", "text"]),
});
export type MovieReference = z.infer<typeof movieReferenceSchema>;

export const movieSoundtrackSchema = z.object({
  path: z.string().min(1).max(300),
  sha256: sha256Field,
  originalName: z.string().max(300),
  durationSeconds: z.number().nonnegative(),
  gainDb: z.number().min(-60).max(12).default(0),
});
export type MovieSoundtrack = z.infer<typeof movieSoundtrackSchema>;

const evenDimension = z
  .number()
  .int()
  .min(MOVIE_LIMITS.minDimension)
  .max(MOVIE_LIMITS.maxDimension)
  .refine((value) => value % 2 === 0, "Must be even");

export const movieOutputSchema = z.object({
  width: evenDimension,
  height: evenDimension,
  fps: z.number().int().min(MOVIE_LIMITS.minFps).max(MOVIE_LIMITS.maxFps),
});
export type MovieOutput = z.infer<typeof movieOutputSchema>;

export const movieProjectSchema = z
  .object({
    schema: z.literal(1),
    id: idField,
    title: z.string().min(1).max(MOVIE_LIMITS.titleMaxChars),
    rev: z.number().int().nonnegative(),
    createdAt: isoField,
    updatedAt: isoField,
    output: movieOutputSchema,
    script: z.string().max(MOVIE_LIMITS.scriptMaxChars).default(""),
    scenes: z.array(movieSceneSchema).max(MOVIE_LIMITS.maxScenes),
    references: z.array(movieReferenceSchema).max(MOVIE_LIMITS.maxReferences).default([]),
    soundtrack: movieSoundtrackSchema.optional(),
  })
  .superRefine((movie, context) => {
    const seen = new Set<string>();
    let shots = 0;
    for (const scene of movie.scenes) {
      if (seen.has(scene.id)) context.addIssue({ code: "custom", message: `Duplicate id ${scene.id}` });
      seen.add(scene.id);
      for (const shot of scene.shots) {
        shots += 1;
        if (seen.has(shot.id)) context.addIssue({ code: "custom", message: `Duplicate id ${shot.id}` });
        seen.add(shot.id);
        if (shot.activeRevisionId && !shot.revisions.some((revision) => revision.id === shot.activeRevisionId))
          context.addIssue({ code: "custom", message: `Shot ${shot.id} names a missing active revision` });
      }
    }
    if (shots > MOVIE_LIMITS.maxShots) context.addIssue({ code: "custom", message: "Too many shots" });
  });
export type MovieProject = z.infer<typeof movieProjectSchema>;

export function defaultMovieOutput(): MovieOutput {
  return { width: 640, height: 360, fps: 24 };
}

export function allShots(movie: MovieProject): Array<{ scene: MovieScene; shot: MovieShot; index: number }> {
  const result: Array<{ scene: MovieScene; shot: MovieShot; index: number }> = [];
  for (const scene of movie.scenes)
    for (const shot of scene.shots) result.push({ scene, shot, index: result.length });
  return result;
}

export function findShot(movie: MovieProject, shotId: string): { scene: MovieScene; shot: MovieShot } | undefined {
  for (const scene of movie.scenes) {
    const shot = scene.shots.find((candidate) => candidate.id === shotId);
    if (shot) return { scene, shot };
  }
  return undefined;
}

export function activeRevision(shot: MovieShot): MovieRevision | undefined {
  return shot.activeRevisionId ? shot.revisions.find((revision) => revision.id === shot.activeRevisionId) : undefined;
}
