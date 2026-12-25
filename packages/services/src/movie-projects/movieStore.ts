// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Files of one movie project (specs/movie-projects.md, "Files"): contained, atomic, never rewriting
// a project that fails validation.
import { randomBytes } from "node:crypto";
import { copyFile, lstat, readdir, realpath, rename, rm, stat } from "node:fs/promises";
import { isAbsolute, join, extname, basename } from "node:path";
import { MOVIES_FOLDER, MOVIE_FILE, MOVIE_ID_PATTERN, movieProjectSchema, type MovieProject } from "@orvlet/shared/movie-project";
import { type MovieSummary, deriveTimeline } from "@orvlet/shared/movie-project-timeline";
import { containedDir, readContainedFile, writeContainedAtomically } from "../artifacts/designSystemFiles.js";
import { sha256OfFile } from "./movieMedia.js";

export function newId(prefix: string): string {
  return `${prefix}-${randomBytes(4).toString("hex")}`;
}

export class MovieStaleError extends Error {}

export async function movieFolder(root: string, movieId: string, create = false): Promise<string> {
  if (!MOVIE_ID_PATTERN.test(movieId)) throw new Error("That movie id is not valid.");
  if (create) return containedDir(root, [MOVIES_FOLDER, movieId]);
  const base = join(root, MOVIES_FOLDER, movieId);
  const info = await lstat(base).catch(() => null);
  if (!info?.isDirectory()) throw new Error("No such movie in this project.");
  return containedDir(root, [MOVIES_FOLDER, movieId]);
}

export async function readMovie(root: string, movieId: string): Promise<MovieProject> {
  const folder = await movieFolder(root, movieId);
  const data = await readContainedFile(folder, MOVIE_FILE);
  if (!data) throw new Error("This movie has no project file.");
  let parsed: unknown;
  try {
    parsed = JSON.parse(data.toString("utf8"));
  } catch {
    throw new Error("movie.json is not valid JSON. Orvlet did not change it.");
  }
  const result = movieProjectSchema.safeParse(parsed);
  if (!result.success)
    throw new Error(`movie.json is not a valid movie project (${result.error.issues[0]?.message ?? "unknown"}). Orvlet did not change it.`);
  if (result.data.id !== movieId) throw new Error("movie.json names a different movie. Orvlet did not change it.");
  return result.data;
}

/** Writes `movie` with `rev + 1`; `expectedRev` must equal the stored revision. */
export async function writeMovie(
  root: string,
  movie: MovieProject,
  expectedRev: number,
  now: () => string,
): Promise<MovieProject> {
  const folder = await movieFolder(root, movie.id, true);
  const current = await readContainedFile(folder, MOVIE_FILE);
  if (current) {
    const stored = movieProjectSchema.safeParse(JSON.parse(current.toString("utf8")));
    if (!stored.success) throw new Error("movie.json is not a valid movie project. Orvlet did not change it.");
    if (stored.data.rev !== expectedRev)
      throw new MovieStaleError("This movie changed in another window. Reload it and repeat the edit.");
  } else if (expectedRev !== 0) {
    throw new MovieStaleError("This movie no longer exists.");
  }
  const next: MovieProject = { ...movie, rev: expectedRev + 1, updatedAt: now() };
  await writeContainedAtomically(folder, MOVIE_FILE, `${JSON.stringify(next, null, 2)}\n`);
  return next;
}

export async function listMovies(root: string): Promise<MovieSummary[]> {
  const base = join(root, MOVIES_FOLDER);
  const entries = await readdir(base, { withFileTypes: true }).catch(() => []);
  const summaries: MovieSummary[] = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory() || !MOVIE_ID_PATTERN.test(entry.name)) continue;
    try {
      const movie = await readMovie(root, entry.name);
      const timeline = deriveTimeline(movie);
      summaries.push({
        id: movie.id,
        title: movie.title,
        rev: movie.rev,
        updatedAt: movie.updatedAt,
        shots: timeline.shots.length,
        totalSeconds: timeline.totalSeconds,
      });
    } catch (error) {
      summaries.push({
        id: entry.name,
        title: entry.name,
        rev: 0,
        updatedAt: "",
        shots: 0,
        totalSeconds: 0,
        invalid: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return summaries;
}

/** Copies `source` into `folder/relativeDir/<name>` through a temporary file; returns SHA-256 and size. */
export async function copyIntoMovie(
  folder: string,
  relativeDirSegments: readonly string[],
  fileName: string,
  source: string,
): Promise<{ relativePath: string; sha256: string; bytes: number }> {
  const dir = await containedDir(folder, relativeDirSegments);
  const target = join(dir, fileName);
  const temp = join(dir, `.${fileName}.${process.pid}.${Date.now()}.tmp`);
  try {
    await copyFile(source, temp);
    const sha256 = await sha256OfFile(temp);
    const bytes = (await stat(temp)).size;
    await rename(temp, target);
    return { relativePath: [...relativeDirSegments, fileName].join("/"), sha256, bytes };
  } finally {
    await rm(temp, { force: true });
  }
}

/** A regular, readable file the user chose; links are resolved but must end at a regular file. */
export async function chosenFile(path: unknown, label: string): Promise<{ real: string; bytes: number; name: string }> {
  if (typeof path !== "string" || !isAbsolute(path)) throw new Error(`Choose a ${label} file.`);
  const info = await stat(path).catch(() => null);
  if (!info?.isFile()) throw new Error(`The ${label} file does not exist or is not a regular file.`);
  return { real: await realpath(path), bytes: info.size, name: basename(path) };
}

export function safeExtension(path: string, allowed: readonly string[], fallback: string): string {
  const extension = extname(path).slice(1).toLowerCase();
  return allowed.includes(extension) ? extension : fallback;
}
