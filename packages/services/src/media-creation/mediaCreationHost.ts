// The Local Host's media creation service (specs/media-creation-jobs.md, "Local Host service" and
// "Desktop routes"): one job service per Host, routes rebuilt from settings and the user's route
// file on every call, a workspace sink confined to `.orvlet/media`, and restart recovery that runs
// once before the first answer.
import { randomBytes } from "node:crypto";
import { mkdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  MEDIA_INPUT_ASSET_MAX_BYTES,
  isRemoteWorkspaceIdentity,
  mediaCreationSubmitRequestSchema,
  mediaJobRefSchema,
  mediaTranscribeRequestSchema,
  mediaWorkspaceRequestSchema,
  type MediaWorkspaceRef,
  type OrvletGenerateMediaRequestParams,
  type OrvletGenerateMediaResponse,
} from "@orvlet/shared";
import type { RunnerTaskHost } from "@orvlet/shared/node/runner-tasks";
import { HYBRID_ROUTE_PREFIX, RUNNER_TOOL_ROUTE_PREFIX } from "@orvlet/shared/media-tool-routes";
import type { OrvletEngineMediaService } from "../model-provider/orvletEngineMedia.js";
import type { LoadedCommandRoutes } from "../movie-projects/movieCommandRoutes.js";
import { createEngineImageRoute } from "./engineImageRoute.js";
import { createCommandVideoMediaRoute, createEngineSpeechRoute } from "./localMediaRoutes.js";
import type { IMediaCreationService, MediaRouteView } from "./mediaCreation.js";
import { createMediaCreationService } from "./mediaCreationService.js";
import { addDocumentParserRoutes, type DocumentParserRouteOptions } from "./documentParserRoutes.js";
import { addToolRoutes, type ResolvedRoute } from "./toolMediaRoutes.js";
import { addWatchModelRoutes, type WatchModelRouteOptions } from "./watchModelRoutes.js";
import { listTranscribeRoutes, transcribeWithToolRoute } from "./toolTranscribe.js";
import {
  mediaWorkspaceKey,
  type ArtifactSink,
  MEDIA_JOB_TERMINAL_STATES,
  type MediaInputAsset,
  type MediaJobRecord,
} from "./mediaCreationTypes.js";
import { createMediaJobStore } from "./mediaJobStore.js";

export interface MediaCreationHostOptions {
  /** `<dataRoot>/media-jobs/v1`. */
  rootDir: () => string;
  /** The desktop Local Host's engine; absent elsewhere, which offers no engine routes. */
  engine?: {
    media: Pick<OrvletEngineMediaService, "generateImage" | "synthesize" | "listVoices">;
    /** The image model chosen in settings (never starts the engine). */
    chosenImageModel: () => Promise<string | null>;
    /** The Read aloud voice from settings, if any. */
    chosenVoice: () => Promise<string | undefined>;
  };
  /** The user's movie command routes (`specs/movie-projects.md`); only local video-model routes are offered. */
  commandRoutes?: () => Promise<LoadedCommandRoutes>;
  /**
   * The user's media tool route file (`~/.orvlet/media-routes/v1/routes.json`,
   * specs/media-tool-routes.md) and what runner tool jobs run with (HOME locates the runner
   * environments; ssh runs with this environment).
   */
  toolRoutes?: { path: () => string; runnerHost: RunnerTaskHost };
  /** Document parsers installed in the model library, offered as `document` routes (specs/document-parser-library.md). */
  documentParsers?: DocumentParserRouteOptions;
  /** Watch models the bundled engine runs natively (specs/model-watch-oct-2026.md, "Native routes"). */
  watchModels?: WatchModelRouteOptions;
  /** How often a runner job's status is read while it is followed (default 3 s). */
  followIntervalMs?: number;
  onWarning?: (message: string) => void;
  now?: () => number;
  /**
   * True on a Host that runs next to a remote workspace (`desktop-attached-remote`): it owns the
   * files behind remote identities. The window's local Host leaves this false and refuses them.
   */
  ownsRemoteWorkspaces?: boolean;
}

export type MediaCreationHost = IMediaCreationService & {
  /** GenerateMedia (agent): one job on a local route, awaited until it settles. */
  generateForAgent(request: OrvletGenerateMediaRequestParams, signal: AbortSignal): Promise<OrvletGenerateMediaResponse>;
  /** Host shutdown: stops local runs (their tools' process groups) and records them interrupted. */
  disposeAllAndWait(): Promise<void>;
  disposeAll(): void;
};

function isInside(root: string, path: string): boolean {
  const inside = relative(root, path);
  return inside !== "" && !inside.startsWith(`..${sep}`) && inside !== ".." && !isAbsolute(inside);
}

function admitWorkspace(workspace: MediaWorkspaceRef, ownsRemoteWorkspaces: boolean): MediaWorkspaceRef {
  const identity = workspace.workspaceIdentity?.trim();
  if (identity && !ownsRemoteWorkspaces && isRemoteWorkspaceIdentity(identity)) {
    throw new Error("This project is on a remote host; its own Host keeps its media jobs.");
  }
  if (!isAbsolute(workspace.workspacePath)) throw new Error("The project folder must be an absolute path.");
  return { workspacePath: workspace.workspacePath, ...(identity ? { workspaceIdentity: identity } : {}) };
}

/** Writes artifacts only below `<workspace>/.orvlet/media/`, through a temporary file and a rename. */
export function createWorkspaceMediaSink(): ArtifactSink {
  return {
    async write(target, relativePath, bytes) {
      if (!relativePath.startsWith(".orvlet/media/") || relativePath.split("/").includes("..")) {
        throw new Error("Media artifacts are written only below .orvlet/media.");
      }
      const root = await realpath(target.workspacePath);
      const path = resolve(root, relativePath);
      if (!isInside(join(root, ".orvlet", "media"), path)) throw new Error("The artifact path leaves the project.");
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      const temp = `${path}.${randomBytes(4).toString("hex")}.partial`;
      try {
        await writeFile(temp, bytes, { mode: 0o600, flag: "wx" });
        await rename(temp, path);
      } catch (error) {
        await rm(temp, { force: true });
        throw error;
      }
    },
  };
}

async function readInputAssets(workspace: MediaWorkspaceRef, paths: readonly string[]): Promise<MediaInputAsset[]> {
  if (paths.length === 0) return [];
  const root = await realpath(workspace.workspacePath);
  const assets: MediaInputAsset[] = [];
  for (const path of paths) {
    let real: string;
    try {
      real = await realpath(resolve(root, path));
    } catch {
      throw new Error(`${path} was not found in the project.`);
    }
    if (!isInside(root, real)) throw new Error(`${path} resolves outside the project; links to outside files are refused.`);
    const info = await stat(real);
    if (!info.isFile()) throw new Error(`${path} is not a file.`);
    if (info.size > MEDIA_INPUT_ASSET_MAX_BYTES) throw new Error(`${path} is larger than ${MEDIA_INPUT_ASSET_MAX_BYTES / (1024 * 1024)} MB.`);
    assets.push({ name: basename(real), bytes: new Uint8Array(await readFile(real)) });
  }
  return assets;
}

/** A windowed video job's plan in one sentence, for the agent's GenerateMedia result (row 1634). */
function windowSummary(job: MediaJobRecord): string {
  const windows = job.progress?.windows;
  if (!windows) return "";
  const count = windows.items.length;
  const kept = windows.items.filter((item) => item.kept).length;
  return `Made as ${count} overlapping window${count === 1 ? "" : "s"} of ${windows.windowFrames} frames (overlap ${windows.overlapFrames}, ${windows.blendFrames === 0 ? "hard cut" : `crossfade ${windows.blendFrames}`}), ${windows.totalFrames} frames at ${windows.fps} fps${kept ? `; ${kept} window(s) kept from an earlier attempt` : ""}.`;
}

export function createMediaCreationHost(options: MediaCreationHostOptions): MediaCreationHost {
  const now = options.now ?? Date.now;
  const ownsRemoteWorkspaces = options.ownsRemoteWorkspaces === true;
  const service = createMediaCreationService({
    routes: [],
    store: createMediaJobStore({ rootDir: options.rootDir, now, ...(options.onWarning ? { onWarning: options.onWarning } : {}) }),
    sink: createWorkspaceMediaSink(),
    now,
  });
  let recovered: Promise<unknown> | undefined;
  let disposed = false;
  const following = new Map<string, Promise<void>>();
  const followMinutes = new Map<string, number>();
  const followIntervalMs = options.followIntervalMs ?? 3_000;
  const ready = () => (recovered ??= (async () => {
    try {
      await service.recover();
    } catch (error) {
      options.onWarning?.(`Media jobs could not be recovered: ${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    // Runner jobs that were in flight when the Host stopped are followed again from the runner's
    // current state; nothing is started again (specs/media-tool-routes.md, "Following and restart").
    await applyRoutes().catch((error: unknown) => options.onWarning?.(`Media routes could not be read: ${String(error)}`));
    for (const job of service.listAll()) {
      if (job.routeKind !== "local" && job.providerJobId && (job.state === "queued" || job.state === "running" || job.state === "canceling")) follow(job.jobId);
    }
  })());

  const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms).unref?.());

  /**
   * Reads a runner job's status every few seconds until it settles (and its result is imported), up
   * to the route's time limit plus five minutes; after that the job is `timed-out` and the user may
   * refresh or cancel it. A hybrid job is followed from its stage 2 submission.
   */
  function follow(jobId: string): void {
    if (following.has(jobId) || disposed) return;
    const run = (async () => {
      const started = now();
      for (;;) {
        if (disposed) return;
        const job = service.get(jobId);
        if (!job || MEDIA_JOB_TERMINAL_STATES.includes(job.state) || job.state === "timed-out") return;
        if (job.providerJobId) break;
        if (now() - started > 24 * 60 * 60_000) return;
        await sleep(followIntervalMs);
      }
      const job = service.get(jobId)!;
      const minutes = (followMinutes.get(job.routeId) ?? 60) + 5;
      const deadline = (job.submittedAt ?? job.createdAt) + minutes * 60_000;
      for (;;) {
        if (disposed) return;
        const current = await service.refresh(jobId);
        if (!current || MEDIA_JOB_TERMINAL_STATES.includes(current.state) || current.state === "timed-out") return;
        if (now() >= deadline) {
          await service.markTimedOut(jobId, `The runner job did not finish within ${minutes} minutes. It may still be running there; refresh or cancel it.`);
          return;
        }
        await sleep(followIntervalMs);
      }
    })().catch((error: unknown) => options.onWarning?.(`Following media job ${jobId} stopped: ${String(error)}`)).finally(() => following.delete(jobId));
    following.set(jobId, run);
  }

  async function resolveRoutes(): Promise<ResolvedRoute[]> {
    const entries: ResolvedRoute[] = [];
    const engine = options.engine;
    if (engine) {
      const model = await engine.chosenImageModel().catch(() => null);
      entries.push(
        model
          ? { route: createEngineImageRoute({ media: engine.media, model, control: true }), available: true }
          : {
              route: createEngineImageRoute({ media: engine.media, model: "(no image model chosen)" }),
              available: false,
              reason: "No image model is chosen. Choose one in Settings, Model library, Use for images.",
            },
      );
      const voice = await engine.chosenVoice().catch(() => undefined);
      entries.push({
        route: createEngineSpeechRoute({
          media: {
            synthesize: async (request) => {
              const chosen = request.voice || (await engine.media.listVoices(request.signal ? { signal: request.signal } : {}))[0]?.id;
              if (!chosen) throw new Error("The Orvlet Engine lists no speech voice on this Mac.");
              return engine.media.synthesize({ ...request, voice: chosen });
            },
          },
          voice: voice ?? "",
        }),
        available: true,
      });
    }
    if (options.commandRoutes) {
      const loaded = await options.commandRoutes().catch((error: unknown) => ({ routes: [], problem: String(error) }) as LoadedCommandRoutes);
      if (loaded.problem) options.onWarning?.(loaded.problem);
      for (const movieRoute of loaded.routes) {
        if (movieRoute.info.kind !== "local" || movieRoute.info.traits?.videoModel !== true) continue;
        const check = await movieRoute.available().catch((error: unknown) => ({ ok: false as const, reason: String(error) }));
        entries.push({
          // A windowed route keeps a job's finished windows here between attempts (row 1634).
          route: createCommandVideoMediaRoute(movieRoute, { workRoot: () => join(options.rootDir(), "windows") }),
          available: check.ok,
          ...(check.ok ? {} : { reason: check.reason }),
        });
      }
    }
    if (options.toolRoutes) await addToolRoutes(entries, options.toolRoutes, options.onWarning);
    if (options.documentParsers) await addDocumentParserRoutes(entries, options.documentParsers, options.onWarning);
    if (options.watchModels) await addWatchModelRoutes(entries, options.watchModels, options.onWarning);
    return entries;
  }

  async function applyRoutes(): Promise<ResolvedRoute[]> {
    const entries = await resolveRoutes();
    service.setRoutes(entries.filter((entry) => entry.available).map((entry) => entry.route));
    for (const entry of entries) if (entry.followMinutes) followMinutes.set(entry.route.capabilities.routeId, entry.followMinutes);
    return entries;
  }

  /** Rebuilds the route list; only available routes accept submissions. */
  async function syncRoutes(): Promise<MediaRouteView[]> {
    await ready();
    const entries = await applyRoutes();
    return entries.map((entry) => ({
      ...entry.route.capabilities,
      available: entry.available,
      ...(entry.reason ? { reason: entry.reason } : {}),
    }));
  }

  function owned(job: MediaJobRecord | undefined, workspace: MediaWorkspaceRef): MediaJobRecord | null {
    return job && job.workspaceIdentity === mediaWorkspaceKey(workspace) ? job : null;
  }

  async function submitAdmitted(
    workspace: MediaWorkspaceRef,
    request: Omit<Parameters<typeof service.submit>[0], "workspacePath" | "workspaceIdentity">,
  ) {
    const views = await syncRoutes();
    const view = views.find((entry) => entry.routeId === request.routeId);
    if (view && !view.available) {
      return { ok: false as const, code: "unknown-route" as const, message: `${view.provider} is not available: ${view.reason ?? "unavailable"}` };
    }
    const result = await service.submit({ ...request, workspacePath: workspace.workspacePath, ...(workspace.workspaceIdentity ? { workspaceIdentity: workspace.workspaceIdentity } : {}) });
    if (result.ok && !result.duplicate && (request.routeId.startsWith(RUNNER_TOOL_ROUTE_PREFIX) || request.routeId.startsWith(HYBRID_ROUTE_PREFIX))) follow(result.job.jobId);
    return result;
  }

  // A Host with runner routes picks up jobs that were in flight when it last stopped.
  if (options.toolRoutes) setTimeout(() => void ready(), 0).unref?.();

  return {
    async listRoutes(request) {
      const parsed = mediaWorkspaceRequestSchema.parse(request);
      admitWorkspace(parsed.workspace, ownsRemoteWorkspaces);
      return syncRoutes();
    },
    async submit(request) {
      const parsed = mediaCreationSubmitRequestSchema.parse(request);
      const workspace = admitWorkspace(parsed.workspace, ownsRemoteWorkspaces);
      const inputAssets = await readInputAssets(workspace, parsed.inputAssetPaths ?? []);
      return submitAdmitted(workspace, {
        routeId: parsed.routeId,
        modality: parsed.modality,
        prompt: parsed.prompt,
        ...(parsed.durationSeconds !== undefined ? { durationSeconds: parsed.durationSeconds } : {}),
        ...(parsed.count !== undefined ? { count: parsed.count } : {}),
        ...(parsed.settings ? { settings: parsed.settings } : {}),
        ...(inputAssets.length ? { inputAssets } : {}),
        ...(parsed.consent ? { consent: parsed.consent } : {}),
        ...(parsed.idempotencyKey ? { idempotencyKey: parsed.idempotencyKey } : {}),
      });
    },
    async list(request) {
      const parsed = mediaWorkspaceRequestSchema.parse(request);
      const workspace = admitWorkspace(parsed.workspace, ownsRemoteWorkspaces);
      await ready();
      return service.list(workspace);
    },
    async get(request) {
      const parsed = mediaJobRefSchema.parse(request);
      const workspace = admitWorkspace(parsed.workspace, ownsRemoteWorkspaces);
      await ready();
      return owned(service.get(parsed.jobId), workspace);
    },
    async refresh(request) {
      const parsed = mediaJobRefSchema.parse(request);
      const workspace = admitWorkspace(parsed.workspace, ownsRemoteWorkspaces);
      await ready();
      if (!owned(service.get(parsed.jobId), workspace)) return null;
      return owned(await service.refresh(parsed.jobId), workspace);
    },
    async cancel(request) {
      const parsed = mediaJobRefSchema.parse(request);
      const workspace = admitWorkspace(parsed.workspace, ownsRemoteWorkspaces);
      await ready();
      if (!owned(service.get(parsed.jobId), workspace)) return null;
      return owned(await service.cancel(parsed.jobId), workspace);
    },
    async listTranscribeRoutes(request) {
      const parsed = mediaWorkspaceRequestSchema.parse(request);
      admitWorkspace(parsed.workspace, ownsRemoteWorkspaces);
      return options.toolRoutes ? await listTranscribeRoutes(options.toolRoutes.path()) : [];
    },
    async transcribe(request) {
      const parsed = mediaTranscribeRequestSchema.parse(request);
      const workspace = admitWorkspace(parsed.workspace, ownsRemoteWorkspaces);
      if (!options.toolRoutes) return { ok: false, message: "No media tool routes are configured on this host." };
      return await transcribeWithToolRoute({ toolsPath: options.toolRoutes.path(), routeId: parsed.routeId, workspacePath: workspace.workspacePath, audioPath: parsed.audioPath });
    },
    async retry(request) {
      const parsed = mediaJobRefSchema.parse(request);
      const workspace = admitWorkspace(parsed.workspace, ownsRemoteWorkspaces);
      await ready();
      if (!owned(service.get(parsed.jobId), workspace)) return { ok: false, message: "No such media job in this project." };
      // The route list may have changed since the job ran (a route file edit): use the current one.
      await applyRoutes();
      return service.retry(parsed.jobId);
    },
    disposeAllAndWait: async () => {
      disposed = true;
      await service.shutdown();
      await Promise.allSettled(following.values());
    },
    disposeAll: () => {
      disposed = true;
      void service.shutdown();
    },
    async generateForAgent(request, signal) {
      const workspace = admitWorkspace({
        workspacePath: request.workspace.workspacePath,
        ...(request.workspace.workspaceIdentity ? { workspaceIdentity: request.workspace.workspaceIdentity } : {}),
      }, ownsRemoteWorkspaces);
      const views = await syncRoutes();
      const candidates = views.filter((view) => view.kind === "local" && view.available && view.modalities[request.modality]);
      let routeId = request.routeId;
      if (routeId) {
        const chosen = views.find((view) => view.routeId === routeId);
        if (!chosen) return { ok: false, errorMessage: `No media route named ${routeId}. Local routes for ${request.modality}: ${candidates.map((view) => view.routeId).join(", ") || "none"}.` };
        if (chosen.kind !== "local") return { ok: false, errorMessage: `${chosen.provider} is an external service; only the user can choose it in Settings, Media, with an explicit consent.` };
      } else if (candidates.length !== 1) {
        return {
          ok: false,
          errorMessage: candidates.length === 0
            ? `No local route creates ${request.modality} on this Mac.`
            : `Several local routes create ${request.modality}; name one in route_id: ${candidates.map((view) => view.routeId).join(", ")}.`,
        };
      } else {
        routeId = candidates[0]!.routeId;
      }
      const inputAssets = (request.inputAssets ?? []).map((asset) => ({ name: asset.name, bytes: new Uint8Array(Buffer.from(asset.base64, "base64")) }));
      const result = await submitAdmitted(workspace, {
        routeId,
        modality: request.modality,
        prompt: request.prompt,
        ...(request.durationSeconds !== undefined ? { durationSeconds: request.durationSeconds } : {}),
        ...(request.count !== undefined ? { count: request.count } : {}),
        ...(request.settings ? { settings: request.settings } : {}),
        ...(inputAssets.length ? { inputAssets } : {}),
        idempotencyKey: request.requestId,
      });
      if (!result.ok) return { ok: false, errorMessage: result.message };
      const jobId = result.job.jobId;
      const onAbort = () => void service.cancel(jobId);
      signal.addEventListener("abort", onAbort, { once: true });
      try {
        await service.whenSettled(jobId);
      } finally {
        signal.removeEventListener("abort", onAbort);
      }
      const job = service.get(jobId) ?? result.job;
      if (job.state !== "succeeded") {
        return { ok: false, errorMessage: `The ${job.modality} job ${job.jobId} ended ${job.state}${job.message ? `: ${job.message}` : "."}` };
      }
      return {
        ok: true,
        jobId: job.jobId,
        state: job.state,
        routeId: job.routeId,
        model: job.model,
        ...(job.message || job.progress?.windows ? { message: [job.message, windowSummary(job)].filter(Boolean).join(" ") } : {}),
        artifacts: job.artifacts.map((artifact) => ({ path: artifact.path, mime: artifact.mime, bytes: artifact.bytes, sha256: artifact.sha256 })),
      };
    },
  };
}

