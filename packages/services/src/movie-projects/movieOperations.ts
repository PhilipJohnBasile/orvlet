// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Clip generation through a route and shot narration (specs/movie-projects.md): the long-running,
// cancellable operations of a movie project, run under the host's per-movie lock helpers.
import { rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { MOVIE_LIMITS, findShot, type MovieRevision } from "@orvlet/shared/movie-project";
import type { MovieDetail } from "@orvlet/shared/movie-project-timeline";
import { containedDir, readContainedFile, sha256Hex, writeContainedAtomically } from "../artifacts/designSystemFiles.js";
import type { MovieOperationResult, MovieShotOperation } from "./movieHost.js";
import { MovieCancelledError, probeMedia, sha256OfFile, throwIfCancelled, type MovieTools } from "./movieMedia.js";
import type { MovieRoute } from "./movieRoutes.js";
import { movieFolder, newId, readMovie } from "./movieStore.js";

/** The slice of the Orvlet Engine's speech this feature needs. */
const CLIP_LENGTH_TOLERANCE_SECONDS = 0.5;

export interface MovieSpeechEngine {
  synthesize(request: {
    text: string;
    voice: string;
    model?: "apple-speech" | "qwen3-tts-1.7b";
    signal?: AbortSignal;
  }): Promise<Uint8Array>;
  listVoices(options?: { signal?: AbortSignal }): Promise<ReadonlyArray<{ id: string; name: string; language: string; quality: number }>>;
}

/** What the host lends these operations. */
export interface MovieOpsContext {
  routes(): Promise<MovieRoute[]>;
  tools(): Promise<MovieTools>;
  now(): string;
  speech: MovieSpeechEngine | undefined;
  startJob(root: string, movieId: string, requested: string | undefined): { signal: AbortSignal; done: () => void; jobId: string };
  append(
    root: string,
    movieId: string,
    shotId: string,
    update: (movie: Awaited<ReturnType<typeof readMovie>>, shot: ReturnType<typeof findShot> & object) => void,
  ): Promise<void>;
  detail(root: string, movieId: string): Promise<MovieDetail>;
}

export async function generateClip(
  ctx: MovieOpsContext,
  root: string,
  movieId: string,
  operation: Extract<MovieShotOperation, { type: "generate" }>,
): Promise<MovieOperationResult> {
  const folder = await movieFolder(root, movieId);
  const movie = await readMovie(root, movieId);
  const found = findShot(movie, operation.shotId);
  if (!found) throw new Error("No such shot.");
  const { shot } = found;
  const route = (await ctx.routes()).find((candidate) => candidate.info.id === operation.routeId);
  if (!route) throw new Error("That generator route does not exist.");
  const job = ctx.startJob(root, movieId, operation.jobId);
  const cancelled = async (): Promise<MovieOperationResult> => ({
    detail: await ctx.detail(root, movieId),
    outcome: { ok: false, cancelled: true, reason: "Cancelled. The shot keeps its earlier clip." },
  });
  const recordFailure = async (reason: string): Promise<MovieOperationResult> => {
    await ctx.append(root, movieId, operation.shotId, (_movie, { shot: target }) => {
      target.lastFailure = { at: ctx.now(), routeId: route.info.id, reason: reason.slice(0, 1000) };
    });
    return { detail: await ctx.detail(root, movieId), outcome: { ok: false, reason } };
  };
  const revisionId = newId("rev");
  const shotDir = await containedDir(folder, ["shots", operation.shotId]);
  const outPath = join(shotDir, `.${revisionId}.tmp.mp4`);
  const finalPath = join(shotDir, `${revisionId}.mp4`);
  try {
    const state = await route.available();
    if (!state.ok) return await recordFailure(`${route.info.label} is unavailable: ${state.reason}`);
    if (shot.durationSeconds > route.info.maxClipSeconds)
      return await recordFailure(
        `${shot.title} lasts ${shot.durationSeconds} s, over the ${route.info.maxClipSeconds} s limit of ${route.info.label}. Split it into shorter shots.`,
      );
    const referenceHashes: Record<string, string> = {};
    const images: string[] = [];
    for (const referenceId of shot.referenceIds) {
      const reference = movie.references.find((candidate) => candidate.id === referenceId);
      if (!reference) continue;
      const data = await readContainedFile(folder, reference.path).catch(() => null);
      if (!data) return await recordFailure(`The file for reference ${reference.name} is missing.`);
      referenceHashes[referenceId] = sha256Hex(data);
      if (reference.mediaKind === "image") images.push(join(folder, reference.path));
    }
    const seed = Number.isSafeInteger(operation.seed) ? (operation.seed as number) : Number.parseInt(newId("s").slice(2), 16);
    throwIfCancelled(job.signal);
    await route.generate({
      prompt: shot.prompt,
      durationSeconds: shot.durationSeconds,
      width: movie.output.width,
      height: movie.output.height,
      fps: movie.output.fps,
      seed,
      referenceImages: images,
      outPath,
      signal: job.signal,
    });
    throwIfCancelled(job.signal);
    // The route's file must be a playable video before it becomes a revision.
    const tools = await ctx.tools();
    const info = await probeMedia(tools, outPath).catch(() => null);
    if (!info?.hasVideo || !(info.durationSeconds > 0))
      throw new Error(`${route.info.label} wrote a file that is not a playable video.`);
    // A route's limit holds for what it returns, not only for what is asked: a tool that ignores the requested length must not
    // slip a longer clip in as a revision (half a second of encoder rounding is tolerated).
    if (info.durationSeconds > route.info.maxClipSeconds + CLIP_LENGTH_TOLERANCE_SECONDS)
      throw new Error(
        `${route.info.label} wrote a ${info.durationSeconds.toFixed(1)} s clip, over its ${route.info.maxClipSeconds} s limit, so it was not kept.`,
      );
    await rename(outPath, finalPath);
    const revision: MovieRevision = {
      id: revisionId,
      createdAt: ctx.now(),
      kind: "generated",
      path: `shots/${operation.shotId}/${revisionId}.mp4`,
      sha256: await sha256OfFile(finalPath),
      probe: {
        width: info.width, height: info.height, fps: info.fps,
        durationSeconds: info.durationSeconds, hasAudio: info.hasAudio,
      },
      route: { id: route.info.id, label: route.info.label },
      prompt: shot.prompt,
      seed,
      referenceHashes,
    };
    await ctx.append(root, movieId, operation.shotId, (_movie, { shot: target }) => {
      if (target.revisions.length >= MOVIE_LIMITS.maxRevisionsPerShot) throw new Error("This shot has too many revisions.");
      target.revisions.push(revision);
      target.activeRevisionId = revision.id;
      delete target.lastFailure;
    });
    return { detail: await ctx.detail(root, movieId), outcome: { ok: true } };
  } catch (error) {
    await rm(outPath, { force: true });
    await rm(finalPath, { force: true }).catch(() => undefined);
    // A cancelled run is the user's choice: no failure is recorded and the earlier clip stays.
    if (job.signal.aborted || error instanceof MovieCancelledError) return cancelled();
    return recordFailure(error instanceof Error ? error.message : String(error));
  } finally {
    job.done();
  }
}

export async function narrateShot(
  ctx: MovieOpsContext,
  root: string,
  movieId: string,
  operation: Extract<MovieShotOperation, { type: "narrate" }>,
): Promise<MovieOperationResult> {
  const speech = ctx.speech;
  if (!speech) throw new Error("Narration needs the Orvlet Engine, which runs only in the Orvlet desktop app on this Mac.");
  const text = typeof operation.text === "string" ? operation.text.trim() : "";
  if (!text || text.length > MOVIE_LIMITS.narrationMaxChars) throw new Error("The narration is 1 to 1000 characters.");
  const folder = await movieFolder(root, movieId);
  const movie = await readMovie(root, movieId);
  if (!findShot(movie, operation.shotId)) throw new Error("No such shot.");
  const job = ctx.startJob(root, movieId, operation.jobId);
  try {
    const model = operation.model ?? "apple-speech";
    let voice = typeof operation.voice === "string" && operation.voice.trim() ? operation.voice.trim() : "";
    if (!voice) {
      const voices = await speech.listVoices({ signal: job.signal });
      const english = [...voices].filter((entry) => /^en([-_]|$)/i.test(entry.language)).sort((a, b) => b.quality - a.quality);
      voice = (english[0] ?? voices[0])?.id ?? "";
      if (!voice) throw new Error("The Orvlet Engine reports no speech voice.");
    }
    const audio = await speech.synthesize({ text, voice, model, signal: job.signal });
    throwIfCancelled(job.signal);
    const id = newId("nar");
    const relative = `shots/${operation.shotId}/${id}.wav`;
    await writeContainedAtomically(folder, relative, Buffer.from(audio));
    const info = await probeMedia(await ctx.tools(), join(folder, relative)).catch(() => null);
    if (!info?.hasAudio || !(info.durationSeconds > 0)) {
      await rm(join(folder, relative), { force: true });
      throw new Error("The generated speech is not audio Orvlet can read.");
    }
    const narration = {
      text,
      voice,
      model,
      path: relative,
      sha256: sha256Hex(Buffer.from(audio)),
      durationSeconds: info.durationSeconds,
      at: ctx.now(),
    };
    await ctx.append(root, movieId, operation.shotId, (_movie, { shot: target }) => {
      target.narration = narration;
    });
    return { detail: await ctx.detail(root, movieId), outcome: { ok: true } };
  } catch (error) {
    if (job.signal.aborted || error instanceof MovieCancelledError)
      return {
        detail: await ctx.detail(root, movieId),
        outcome: { ok: false, cancelled: true, reason: "Cancelled. The shot keeps its earlier narration." },
      };
    return {
      detail: await ctx.detail(root, movieId),
      outcome: { ok: false, reason: error instanceof Error ? error.message : String(error) },
    };
  } finally {
    job.done();
  }
}
