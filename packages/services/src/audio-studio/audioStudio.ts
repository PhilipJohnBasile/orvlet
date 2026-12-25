// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// The audio studio on the Host that owns the workspace (specs/audio-studio.md): one validated
// request crosses the artifact service, the task must belong to the workspace, and every song,
// audio project and dub is changed by one request at a time. Long jobs carry a job id so Cancel
// can stop exactly that job's process group.
import { lstat, mkdir, realpath } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { z } from "zod";
import { audioStudioRequestSchema, type AudioStudioResponse } from "@orvlet/shared/audio-studio";
import type { IArtifactService } from "../artifacts/artifact.js";
import type { DesignTaskWorkspaceCheck } from "../artifacts/designDocuments.js";
import { AudioProjectHost, type OrvletCliProgram } from "./audioProjects.js";
import {
  describeAudioRoutes,
  describeExtendedAudioRoutes,
  extendedAudioRoutesConfigSchema,
  loadAudioRoutes,
  loadExtendedAudioRoutes,
  saveAudioRoutes,
  saveExtendedAudioRoutes,
} from "./audioRoutes.js";
import { CaptionHost, type CaptionHostContext, type CaptionTextGenerate } from "./captions.js";
import { DubHost, type DubEngine } from "./dubs.js";
import { runMossSoundEffect } from "./mossSoundEffectHelper.js";
import { SongHost, type ExtendedSongExportDetail } from "./songs.js";
import { buildOfflineAudioWorkerEnv } from "./yue2Helper.js";

export type { DubEngine } from "./dubs.js";
export type { OrvletCliProgram } from "./audioProjects.js";
export type { CaptionTextGenerate } from "./captions.js";

export interface AudioStudioOptions {
  /** `<data>/audio-routes/v1/routes.json`. */
  routesFile: () => string;
  /** How to run `orvlet audio` on this Host; null when the CLI is not available. */
  cli: () => OrvletCliProgram | null;
  /** The Orvlet Engine media calls (desktop Local Host only). */
  engine?: DubEngine;
  /** Engine transcription and forced alignment for captions (desktop Local Host only, row 1492). */
  captionMedia?: CaptionHostContext["media"];
  /** The workspace text generation that translates captions with the user's chosen model (row 1492). */
  generateText?: CaptionTextGenerate;
  /** Test seam: the media tools caption intake uses. */
  captionIntakeTools?: CaptionHostContext["intakeTools"];
  now?: () => string;
}

interface Scope {
  taskId: string;
  workspacePath: string;
  workspaceIdentity?: string;
}

export function createAudioStudio(isTaskWorkspace: DesignTaskWorkspaceCheck, options: AudioStudioOptions) {
  const now = options.now ?? (() => new Date().toISOString());
  const jobs = new Map<string, AbortController>();
  const locks = new Map<string, Promise<unknown>>();
  const serial = <T>(key: string, work: () => Promise<T>): Promise<T> => {
    const previous = locks.get(key) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(work);
    locks.set(key, next);
    void next.then(
      () => locks.get(key) === next && locks.delete(key),
      () => locks.get(key) === next && locks.delete(key),
    );
    return next;
  };
  const helperEnv = (): Record<string, string | undefined> => buildOfflineAudioWorkerEnv({
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    TMPDIR: process.env.TMPDIR,
    LANG: process.env.LANG,
    // The user's own Hugging Face cache location, when they moved it (read offline only).
    ...(process.env.HF_HOME ? { HF_HOME: process.env.HF_HOME } : {}),
    ...(process.env.HF_HUB_CACHE ? { HF_HUB_CACHE: process.env.HF_HUB_CACHE } : {}),
    NO_COLOR: "1",
  });
  const routes = async () => {
    const loaded = await loadAudioRoutes(options.routesFile());
    return { config: loaded.config, problem: loaded.problem, routes: await describeAudioRoutes(loaded.config, { engine: options.engine !== undefined }) };
  };
  const extendedRoutes = async () => {
    const loaded = await loadExtendedAudioRoutes(options.routesFile());
    return {
      config: loaded.config,
      problem: loaded.problem,
      routes: await describeExtendedAudioRoutes(loaded.config, { engine: options.engine !== undefined }),
    };
  };
  const audioProjects = new AudioProjectHost({ cli: options.cli, routes, helperEnv });
  const songs = new SongHost({ routes: extendedRoutes, now, helperEnv });
  const dubs = new DubHost({ engine: options.engine, audioProjects, routes, now });
  const captions = new CaptionHost({
    media: options.captionMedia,
    generateText: options.generateText,
    routes,
    ...(options.captionIntakeTools ? { intakeTools: options.captionIntakeTools } : {}),
    now,
  });

  const extendedRequestSchema = z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("extendedRoutes") }).strict(),
    z.object({ kind: z.literal("saveExtendedRoutes"), config: extendedAudioRoutesConfigSchema }).strict(),
    z
      .object({
        kind: z.literal("exportSong"),
        songId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u),
        routeId: z.enum(["notation-synth", "local-musicgen", "local-yue2"]),
        prompt: z.string().trim().max(500).optional(),
        seed: z.number().int().min(0).max(2_147_483_647).optional(),
        format: z.enum(["wav", "mp3"]).optional(),
        bitrateKbps: z.union([z.literal(128), z.literal(192), z.literal(256), z.literal(320)]).optional(),
        bpm: z.number().min(20).max(300).optional(),
        style: z.string().trim().max(500).optional(),
        ffmpegPath: z.string().min(2).optional(),
        jobId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u).optional(),
      })
      .strict(),
    z
      .object({
        kind: z.literal("generateSoundEffect"),
        prompt: z.string().trim().min(1).max(1000),
        seconds: z.number().min(0.5).max(60).default(4),
        tokens: z.number().int().min(8).max(1024).optional(),
        seed: z.number().int().min(0).max(2_147_483_647).default(0),
        jobId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u).optional(),
      })
      .strict(),
  ]);

  const admit = async (params: Scope): Promise<string> => {
    if (typeof params?.taskId !== "string" || typeof params.workspacePath !== "string" || !isAbsolute(params.workspacePath)) {
      throw new Error("The audio studio needs a task and a project folder.");
    }
    const info = await lstat(params.workspacePath).catch(() => null);
    if (!info?.isDirectory()) throw new Error(`The folder ${params.workspacePath} does not exist.`);
    const identity = typeof params.workspaceIdentity === "string" && params.workspaceIdentity.trim() ? params.workspaceIdentity : undefined;
    if (!(await isTaskWorkspace({ taskId: params.taskId, workspacePath: params.workspacePath, ...(identity ? { workspaceIdentity: identity } : {}) }))) {
      throw new Error("This task does not belong to that project.");
    }
    return realpath(params.workspacePath);
  };

  const withJob = async <T>(root: string, jobId: string | undefined, work: (signal: AbortSignal) => Promise<T>): Promise<T> => {
    const controller = new AbortController();
    const key = jobId ? `${root}:${jobId}` : undefined;
    if (key) {
      if (jobs.has(key)) throw new Error(`Job ${jobId} is already running.`);
      jobs.set(key, controller);
    }
    try {
      return await work(controller.signal);
    } finally {
      if (key) jobs.delete(key);
    }
  };

  const handleExtended = async (params: Scope & { request: unknown }): Promise<AudioStudioResponse | ExtendedSongExportDetail | Record<string, unknown>> => {
    const root = await admit(params);
    const parsed = audioStudioRequestSchema.safeParse(params.request);
    if (!parsed.success) {
      const ext = extendedRequestSchema.safeParse(params.request);
      if (!ext.success) {
        throw new Error(`The audio studio request is not valid: ${parsed.error.issues[0]?.path.join(".") ?? ""} ${parsed.error.issues[0]?.message ?? ""}`.trim());
      }
      const extReq = ext.data;
      if (extReq.kind === "extendedRoutes") {
        const loaded = await extendedRoutes();
        return { kind: "extendedRoutes", configPath: options.routesFile(), config: loaded.config, routes: loaded.routes };
      }
      if (extReq.kind === "saveExtendedRoutes") {
        await serial("routes", () => saveExtendedAudioRoutes(options.routesFile(), extReq.config));
        const loaded = await extendedRoutes();
        return { kind: "extendedRoutes", configPath: options.routesFile(), config: loaded.config, routes: loaded.routes };
      }
      if (extReq.kind === "exportSong") {
        return serial(`song:${root}:${extReq.songId}`, () => withJob(root, extReq.jobId, (signal) => songs.export(root, extReq, signal)));
      }
      const { config, routes: extRoutes } = await extendedRoutes();
      const sfxRoute = extRoutes.find((r) => r.id === "mlx-moss-soundeffect");
      if (!sfxRoute?.available || !config.python || !config.models.mossSoundEffect) {
        throw new Error(sfxRoute?.reason ?? "The MOSS-SoundEffect route is not configured.");
      }
      const sfxDir = join(root, "audio-studio", "sound-effects");
      await mkdir(sfxDir, { recursive: true });
      const outPath = join(sfxDir, `sfx-${Date.now().toString(36)}.wav`);
      const sfx = await withJob(root, extReq.jobId, (signal) =>
        runMossSoundEffect(
          {
            pythonPath: config.python!,
            modelDir: config.models.mossSoundEffect!,
            ...(config.models.mossAudioTokenizer ? { codecDir: config.models.mossAudioTokenizer } : {}),
            prompt: extReq.prompt,
            seconds: extReq.seconds,
            ...(extReq.tokens !== undefined ? { tokens: extReq.tokens } : {}),
            seed: extReq.seed,
            outputWavPath: outPath,
          },
          { env: helperEnv(), signal },
        ),
      );
      return {
        kind: "soundEffectGenerated",
        outputPath: outPath,
        sampleRate: sfx.sampleRate,
        frames: sfx.frames,
        seconds: sfx.seconds,
        tokens: sfx.tokens,
        modelId: sfx.modelId,
        sha256: sfx.sha256,
      };
    }
    const request = parsed.data;
    switch (request.kind) {
      case "routes": {
        const loaded = await routes();
        return { kind: "routes", configPath: options.routesFile(), config: loaded.config, routes: loaded.routes };
      }
      case "saveRoutes": {
        await serial("routes", () => saveAudioRoutes(options.routesFile(), request.config));
        const loaded = await routes();
        return { kind: "routes", configPath: options.routesFile(), config: loaded.config, routes: loaded.routes };
      }
      case "cancel": {
        const controller = jobs.get(`${root}:${request.jobId}`);
        controller?.abort();
        return { kind: "cancelled", cancelled: controller !== undefined };
      }
      case "listSongs":
        return { kind: "songs", songs: await songs.list(root) };
      case "createSong":
        return songs.create(root, request.title);
      case "readSong":
        return songs.detail(root, request.songId);
      case "editSong":
        return serial(`song:${root}:${request.songId}`, () => songs.edit(root, request.songId, request.expectedRev, request.edit));
      case "exportSong":
        return serial(`song:${root}:${request.songId}`, () => withJob(root, request.jobId, (signal) => songs.export(root, request, signal)));
      case "listAudio":
        return { kind: "audioProjects", projects: await audioProjects.list(root) };
      case "createAudio":
        return audioProjects.create(root, request.name);
      case "readAudio":
        return audioProjects.detail(root, request.projectId);
      case "importAudio":
        return serial(`audio:${root}:${request.projectId}`, () => audioProjects.import(root, request.projectId, request.filePath, request.licenseName));
      case "editAudio":
        return serial(`audio:${root}:${request.projectId}`, () => audioProjects.edit(root, request.projectId, request.sourceId, request.operation));
      case "undoAudio":
      case "redoAudio":
        return serial(`audio:${root}:${request.projectId}`, () => audioProjects.undoRedo(root, request.projectId, request.sourceId, request.kind === "undoAudio" ? "undo" : "redo"));
      case "renderAudio":
        return serial(`audio:${root}:${request.projectId}`, () => audioProjects.render(root, request.projectId, request.sourceId, request.bitDepth, request.clipPolicy));
      case "separateAudio":
        return serial(`audio:${root}:${request.projectId}`, () =>
          withJob(root, request.jobId, (signal) =>
            audioProjects.separate(
              root,
              { projectId: request.projectId, sourceId: request.sourceId, routeId: request.routeId, ...(request.stem ? { stem: request.stem } : {}), ...(request.query ? { query: request.query } : {}) },
              signal,
            ),
          ),
        );
      case "listDubs":
        return { kind: "dubs", dubs: await dubs.list(root) };
      case "createDub":
        return dubs.create(root, request);
      case "readDub":
        return dubs.detail(root, request.dubId);
      case "editDub":
        return serial(`dub:${root}:${request.dubId}`, () => dubs.edit(root, request.dubId, request.expectedRev, request.project));
      case "diarizationStatus":
        return dubs.diarizationStatus();
      case "installDiarization":
        return dubs.installDiarization();
      case "diarizeDub":
        return serial(`dub:${root}:${request.dubId}`, () => withJob(root, request.jobId, (signal) => dubs.diarize(root, request.dubId, signal)));
      case "separateDubBackground":
        return serial(`dub:${root}:${request.dubId}`, () => withJob(root, request.jobId, (signal) => dubs.separateBackground(root, request.dubId, signal)));
      case "renderDub":
        return serial(`dub:${root}:${request.dubId}`, () => withJob(root, request.jobId, (signal) => dubs.render(root, request.dubId, request.checkIntelligibility, signal)));
      case "listCaptions":
        return { kind: "captions", captions: await captions.list(root) };
      case "readCaptions":
        return captions.detail(root, request.captionsId);
      case "produceCaptions": {
        const identity = typeof params.workspaceIdentity === "string" && params.workspaceIdentity.trim() ? params.workspaceIdentity : undefined;
        const target = { workspacePath: params.workspacePath, ...(identity ? { workspaceIdentity: identity } : {}) };
        return serial(`captions:${root}`, () =>
          withJob(root, request.jobId, (signal) =>
            captions.produce(
              root,
              target,
              {
                title: request.title,
                sourcePath: request.sourcePath,
                sourceLanguage: request.sourceLanguage,
                targetLanguage: request.targetLanguage,
                change: request.change,
                glossary: request.glossary,
                selection: request.selection,
              },
              signal,
            ),
          ),
        );
      }
    }
  };
  const handle = (params: Scope & { request: unknown }): Promise<AudioStudioResponse> =>
    handleExtended(params) as Promise<AudioStudioResponse>;

  return { handle, handleExtended };
}

/** Adds the audio studio to an artifact service (specs/audio-studio.md). */
export function withAudioStudio(service: IArtifactService, isTaskWorkspace: DesignTaskWorkspaceCheck, options: AudioStudioOptions): IArtifactService {
  const studio = createAudioStudio(isTaskWorkspace, options);
  return { ...service, audioStudio: (params) => studio.handle(params) };
}
