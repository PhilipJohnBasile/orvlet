// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Movie project operations on one project folder (specs/movie-projects.md): files, revisions,
// generation, import and export, serialized per movie.
import { createHash } from "node:crypto";
import { readdir, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import { MOVIE_LIMITS, defaultMovieOutput, findShot, movieOutputSchema, type MovieProject, type MovieRevision } from "@orvlet/shared/movie-project";
import { MovieEditError, applyMovieEdit, type MovieEdit } from "@orvlet/shared/movie-project-edits";
import { deriveTimeline, timelineHashInput as timelineHashInputOf, type MovieDetail, type MovieExportReport, type MovieRouteInfo, type MovieSummary } from "@orvlet/shared/movie-project-timeline";
import { readContainedFile, sha256Hex } from "../artifacts/designSystemFiles.js";
import { exportMovie } from "./movieExport.js";
import type { LoadedCommandRoutes } from "./movieCommandRoutes.js";
import { generateClip, narrateShot, type MovieOpsContext, type MovieSpeechEngine } from "./movieOperations.js";
export type { MovieSpeechEngine } from "./movieOperations.js";
import { MovieCancelledError, locateMovieTools, probeMedia, sha256OfFile, type MovieTools } from "./movieMedia.js";
import { defaultMovieRoutes, type MovieRoute } from "./movieRoutes.js";
import {
  chosenFile,
  copyIntoMovie,
  listMovies,
  movieFolder,
  newId,
  readMovie,
  safeExtension,
  writeMovie,
} from "./movieStore.js";

export interface MovieScope {
  taskId: string;
  workspacePath: string;
  workspaceIdentity?: string;
}

export type MovieShotOperation =
  | { type: "import"; shotId: string; sourcePath: string }
  /** `jobId` names the run so `cancel` can stop it; the host makes one when it is absent. */
  | { type: "generate"; shotId: string; routeId: string; seed?: number; jobId?: string }
  | { type: "narrate"; shotId: string; text: string; voice?: string; model?: "apple-speech" | "qwen3-tts-1.7b"; jobId?: string }
  | { type: "addReference"; sourcePath: string; name?: string; kind?: "character" | "place" | "style" | "other" }
  | { type: "setSoundtrack"; sourcePath: string };

export interface MovieOperationResult {
  detail: MovieDetail;
  outcome?: { ok: boolean; reason?: string; cancelled?: boolean };
}

const VIDEO_EXTENSIONS = ["mp4", "mov", "m4v", "webm", "mkv", "avi"] as const;
const IMAGE_EXTENSIONS = ["png", "jpg", "jpeg", "webp", "gif"] as const;
const TEXT_EXTENSIONS = ["txt", "md"] as const;
const AUDIO_EXTENSIONS = ["wav", "mp3", "m4a", "aac", "flac", "ogg", "aif", "aiff"] as const;

export interface MovieProjectsOptions {
  /** Built-in routes. */
  routes?: MovieRoute[];
  /** The user's command routes, read on every call (default: none). */
  commandRoutes?: () => Promise<LoadedCommandRoutes>;
  speech?: MovieSpeechEngine;
  tools?: () => Promise<MovieTools>;
  now?: () => Date;
}

const JOB_ID_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;

export class MovieProjectsHost {
  private readonly builtinRoutes: MovieRoute[];
  private readonly commandRoutes: () => Promise<LoadedCommandRoutes>;
  private readonly speech: MovieSpeechEngine | undefined;
  /** Running generations, narrations and exports by `root:movieId:jobId`. */
  private readonly jobs = new Map<string, AbortController>();
  private readonly tools: () => Promise<MovieTools>;
  private readonly now: () => string;
  private readonly locks = new Map<string, Promise<unknown>>();

  constructor(options: MovieProjectsOptions = {}) {
    this.builtinRoutes = options.routes ?? defaultMovieRoutes();
    this.commandRoutes = options.commandRoutes ?? (async () => ({ routes: [] }));
    this.speech = options.speech;
    this.tools = options.tools ?? locateMovieTools;
    const clock = options.now ?? (() => new Date());
    this.now = () => clock().toISOString();
  }

  private serial<T>(key: string, work: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(key) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(work);
    this.locks.set(key, next);
    void next.then(
      () => this.locks.get(key) === next && this.locks.delete(key),
      () => this.locks.get(key) === next && this.locks.delete(key),
    );
    return next;
  }

  private opsContext(): MovieOpsContext {
    return {
      routes: async () => (await this.allRoutes()).routes,
      tools: () => this.tools(),
      now: () => this.now(),
      speech: this.speech,
      startJob: (root, movieId, requested) => this.startJob(root, movieId, requested),
      append: (root, movieId, shotId, update) => this.append(root, movieId, shotId, update),
      detail: (root, movieId) => this.detail(root, movieId),
    };
  }

  private async allRoutes(): Promise<{ routes: MovieRoute[]; problem?: string }> {
    const loaded = await this.commandRoutes().catch((error) => ({
      routes: [] as MovieRoute[],
      problem: error instanceof Error ? error.message : String(error),
    }));
    return { routes: [...this.builtinRoutes, ...loaded.routes], ...(loaded.problem ? { problem: loaded.problem } : {}) };
  }

  async routeInfos(routes?: MovieRoute[]): Promise<MovieRouteInfo[]> {
    return Promise.all(
      (routes ?? (await this.allRoutes()).routes).map(async (route) => {
        const state = await route.available();
        return { ...route.info, available: state.ok, ...(state.ok ? {} : { reason: state.reason }) };
      }),
    );
  }

  /** Registers a running job; the returned `done` must be called when it ends. */
  private startJob(root: string, movieId: string, requested: string | undefined): { signal: AbortSignal; done: () => void; jobId: string } {
    if (requested !== undefined && !JOB_ID_PATTERN.test(requested)) throw new Error("The job id is not valid.");
    const jobId = requested ?? newId("job");
    const key = `${root}:${movieId}:${jobId}`;
    if (this.jobs.has(key)) throw new Error("A job with that id is already running.");
    const controller = new AbortController();
    this.jobs.set(key, controller);
    return { signal: controller.signal, jobId, done: () => void (this.jobs.get(key) === controller && this.jobs.delete(key)) };
  }

  /** Cancels the named job, or every running job of the movie. Stored revisions and files are untouched. */
  cancel(root: string, params: { movieId: string; jobId?: string }): { cancelled: boolean; jobs: number } {
    const prefix = `${root}:${params.movieId}:`;
    let jobs = 0;
    for (const [key, controller] of this.jobs) {
      if (!key.startsWith(prefix) || (params.jobId !== undefined && key !== `${prefix}${params.jobId}`)) continue;
      controller.abort();
      jobs += 1;
    }
    return { cancelled: jobs > 0, jobs };
  }

  private async referenceHashes(folder: string, movie: MovieProject): Promise<Record<string, string>> {
    const hashes: Record<string, string> = {};
    for (const reference of movie.references) {
      const data = await readContainedFile(folder, reference.path).catch(() => null);
      if (data) hashes[reference.id] = sha256Hex(data);
    }
    return hashes;
  }

  async detail(root: string, movieId: string): Promise<MovieDetail> {
    const folder = await movieFolder(root, movieId);
    const movie = await readMovie(root, movieId);
    const loaded = await this.allRoutes();
    const routes = await this.routeInfos(loaded.routes);
    const maxClipSeconds = Math.max(0, ...routes.filter((route) => route.available).map((route) => route.maxClipSeconds));
    const timeline = deriveTimeline(movie, {
      maxClipSeconds,
      currentReferenceHashes: await this.referenceHashes(folder, movie),
    });
    return {
      movie,
      timeline,
      routes,
      exports: await this.listExports(folder, movie),
      ...(loaded.problem ? { routeConfigProblem: loaded.problem } : {}),
      narrationAvailable: Boolean(this.speech),
    };
  }

  private async listExports(folder: string, movie: MovieProject): Promise<MovieDetail["exports"]> {
    const dir = join(folder, "exports");
    const names = (await readdir(dir).catch(() => [])).filter((name) => name.endsWith(".report.json")).sort();
    const exports: MovieDetail["exports"] = [];
    const currentHashes = new Set(
      (["refuse", "black"] as const).map((policy) =>
        createHash("sha256")
          .update(timelineHashInputOf(movie, policy))
          .digest("hex"),
      ),
    );
    for (const name of names) {
      try {
        const report = JSON.parse((await readContainedFile(folder, `exports/${name}`))!.toString("utf8")) as MovieExportReport;
        exports.push({
          timelineHash: report.timelineHash,
          outputPath: report.outputPath,
          current: currentHashes.has(report.timelineHash),
          sha256: report.sha256,
        });
      } catch {
        // a damaged report is not listed
      }
    }
    return exports;
  }

  list(root: string): Promise<MovieSummary[]> {
    return listMovies(root);
  }

  async create(root: string, params: { title: string; output?: unknown }): Promise<MovieDetail> {
    const title = typeof params.title === "string" ? params.title.trim() : "";
    if (!title || title.length > MOVIE_LIMITS.titleMaxChars) throw new Error("The title must be 1 to 120 characters.");
    const outputResult = movieOutputSchema.safeParse(params.output ?? defaultMovieOutput());
    if (!outputResult.success) throw new Error("Output size must be even, 64 to 3840 pixels, and the frame rate 1 to 120.");
    const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 28) || "movie";
    const id = `${slug}-${newId("m").slice(2, 8)}`;
    const stamp = this.now();
    const movie: MovieProject = {
      schema: 1,
      id,
      title,
      rev: 0,
      createdAt: stamp,
      updatedAt: stamp,
      output: outputResult.data,
      script: "",
      scenes: [],
      references: [],
    };
    await writeMovie(root, movie, 0, this.now);
    return this.detail(root, id);
  }

  edit(root: string, params: { movieId: string; expectedRev: number; edit: MovieEdit }): Promise<MovieDetail> {
    return this.serial(`${root}:${params.movieId}`, async () => {
      const movie = await readMovie(root, params.movieId);
      let next: MovieProject;
      try {
        next = applyMovieEdit(movie, params.edit);
      } catch (error) {
        if (error instanceof MovieEditError) throw new Error(error.message);
        throw error;
      }
      await writeMovie(root, next, params.expectedRev, this.now);
      return this.detail(root, params.movieId);
    });
  }

  async operate(
    root: string,
    params: { movieId: string; operation: MovieShotOperation },
  ): Promise<MovieOperationResult> {
    switch (params.operation.type) {
      case "import":
        return this.importClip(root, params.movieId, params.operation);
      case "generate":
        return generateClip(this.opsContext(), root, params.movieId, params.operation);
      case "narrate":
        return narrateShot(this.opsContext(), root, params.movieId, params.operation);
      case "addReference":
        return this.addReference(root, params.movieId, params.operation);
      case "setSoundtrack":
        return this.setSoundtrack(root, params.movieId, params.operation);
      default:
        throw new Error("Unknown movie operation.");
    }
  }

  /** Appends `revision` to a shot under the project lock; the new revision becomes active. */
  private append(
    root: string,
    movieId: string,
    shotId: string,
    update: (movie: MovieProject, shot: ReturnType<typeof findShot> & object) => void,
  ): Promise<void> {
    return this.serial(`${root}:${movieId}`, async () => {
      const movie = await readMovie(root, movieId);
      const found = findShot(movie, shotId);
      if (!found) throw new Error("That shot was removed while the clip was being made.");
      update(movie, found);
      await writeMovie(root, movie, movie.rev, this.now);
    });
  }

  private async importClip(
    root: string,
    movieId: string,
    operation: Extract<MovieShotOperation, { type: "import" }>,
  ): Promise<MovieOperationResult> {
    const folder = await movieFolder(root, movieId);
    const movie = await readMovie(root, movieId);
    if (!findShot(movie, operation.shotId)) throw new Error("No such shot.");
    const file = await chosenFile(operation.sourcePath, "clip");
    if (file.bytes > MOVIE_LIMITS.importMaxBytes) throw new Error("That clip is larger than 2 GiB.");
    const tools = await this.tools();
    let info;
    try {
      info = await probeMedia(tools, file.real);
    } catch {
      throw new Error(`${file.name} is not a video file Orvlet can read.`);
    }
    if (!info.hasVideo) throw new Error(`${file.name} has no video stream.`);
    if (!(info.durationSeconds > 0)) throw new Error(`${file.name} has no duration.`);
    if (info.durationSeconds > MOVIE_LIMITS.importMaxSeconds) throw new Error(`${file.name} is longer than 10 minutes.`);
    const before = await stat(file.real);
    const revisionId = newId("rev");
    const extension = safeExtension(file.name, VIDEO_EXTENSIONS, "mp4");
    const copied = await copyIntoMovie(folder, ["shots", operation.shotId], `${revisionId}.${extension}`, file.real);
    const after = await stat(file.real);
    if (before.mtimeMs !== after.mtimeMs || before.size !== after.size)
      throw new Error(`${file.name} changed while it was being imported. Try again.`);
    const revision: MovieRevision = {
      id: revisionId,
      createdAt: this.now(),
      kind: "imported",
      path: copied.relativePath,
      sha256: copied.sha256,
      originalName: file.name,
      probe: {
        width: info.width, height: info.height, fps: info.fps,
        durationSeconds: info.durationSeconds, hasAudio: info.hasAudio,
      },
      referenceHashes: {},
    };
    await this.append(root, movieId, operation.shotId, (_movie, { shot }) => {
      if (shot.revisions.length >= MOVIE_LIMITS.maxRevisionsPerShot) throw new Error("This shot has too many revisions.");
      shot.revisions.push(revision);
      shot.activeRevisionId = revision.id;
      delete shot.lastFailure;
    });
    return { detail: await this.detail(root, movieId), outcome: { ok: true } };
  }

  private async addReference(
    root: string,
    movieId: string,
    operation: Extract<MovieShotOperation, { type: "addReference" }>,
  ): Promise<MovieOperationResult> {
    const folder = await movieFolder(root, movieId);
    const file = await chosenFile(operation.sourcePath, "reference");
    if (file.bytes > MOVIE_LIMITS.referenceMaxBytes) throw new Error("A reference file is at most 25 MB.");
    const lower = file.name.toLowerCase();
    const extension = lower.includes(".") ? lower.split(".").pop()! : "";
    let mediaKind: "image" | "text";
    if ((TEXT_EXTENSIONS as readonly string[]).includes(extension)) {
      if (file.bytes > 64 * 1024) throw new Error("A text reference is at most 64 KB.");
      mediaKind = "text";
    } else if ((IMAGE_EXTENSIONS as readonly string[]).includes(extension)) {
      const info = await probeMedia(await this.tools(), file.real).catch(() => null);
      if (!info?.hasVideo) throw new Error(`${file.name} is not an image Orvlet can read.`);
      mediaKind = "image";
    } else {
      throw new Error("A reference is a PNG, JPEG, WebP or GIF image, or a .txt or .md note.");
    }
    const referenceId = newId("ref");
    const copied = await copyIntoMovie(folder, ["references"], `${referenceId}.${extension}`, file.real);
    await this.serial(`${root}:${movieId}`, async () => {
      const movie = await readMovie(root, movieId);
      if (movie.references.length >= MOVIE_LIMITS.maxReferences) throw new Error("A movie has at most 100 references.");
      movie.references.push({
        id: referenceId,
        name: (operation.name?.trim() || basename(file.name, `.${extension}`)).slice(0, 120) || "Reference",
        kind: operation.kind ?? "character",
        path: copied.relativePath,
        sha256: copied.sha256,
        note: "",
        mediaKind,
      });
      await writeMovie(root, movie, movie.rev, this.now);
    });
    return { detail: await this.detail(root, movieId), outcome: { ok: true } };
  }

  private async setSoundtrack(
    root: string,
    movieId: string,
    operation: Extract<MovieShotOperation, { type: "setSoundtrack" }>,
  ): Promise<MovieOperationResult> {
    const folder = await movieFolder(root, movieId);
    const file = await chosenFile(operation.sourcePath, "soundtrack");
    if (file.bytes > MOVIE_LIMITS.soundtrackMaxBytes) throw new Error("A soundtrack is at most 500 MB.");
    const info = await probeMedia(await this.tools(), file.real).catch(() => null);
    if (!info?.hasAudio) throw new Error(`${file.name} has no audio Orvlet can read.`);
    const extension = safeExtension(file.name, AUDIO_EXTENSIONS, "wav");
    const digest = (await sha256OfFile(file.real)).slice(0, 12);
    const copied = await copyIntoMovie(folder, ["soundtrack"], `${digest}.${extension}`, file.real);
    await this.serial(`${root}:${movieId}`, async () => {
      const movie = await readMovie(root, movieId);
      movie.soundtrack = {
        path: copied.relativePath,
        sha256: copied.sha256,
        originalName: file.name.slice(0, 300),
        durationSeconds: info.durationSeconds,
        gainDb: movie.soundtrack?.gainDb ?? 0,
      };
      await writeMovie(root, movie, movie.rev, this.now);
    });
    return { detail: await this.detail(root, movieId), outcome: { ok: true } };
  }

  async export(
    root: string,
    params: { movieId: string; gapPolicy?: "refuse" | "black"; jobId?: string },
  ): Promise<MovieExportReport> {
    const gapPolicy = params.gapPolicy === "black" ? "black" : "refuse";
    const job = this.startJob(root, params.movieId, params.jobId);
    try {
      return await this.serial(`${root}:${params.movieId}`, async () => {
        const folder = await movieFolder(root, params.movieId);
        const movie = await readMovie(root, params.movieId);
        const tools = await this.tools();
        return exportMovie({
          folder, movie, tools, gapPolicy, signal: job.signal,
          currentReferenceHashes: await this.referenceHashes(folder, movie),
        });
      });
    } catch (error) {
      if (job.signal.aborted && !(error instanceof MovieCancelledError)) throw new MovieCancelledError();
      throw error;
    } finally {
      job.done();
    }
  }
}

