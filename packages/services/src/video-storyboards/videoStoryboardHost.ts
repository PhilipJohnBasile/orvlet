// Local Host service for video storyboards (specs/video-storyboards-row2643.md): single state
// owner per workspace, story-to-shot planning, reorderable shot edits prior to final join,
// sequential last-frame-conditioned generation, and cancellation cleanup.
import { randomBytes } from "node:crypto";
import {
  buildStoryboardPlanMessages,
  createInitialStoryboardShots,
  LOCAL_SYNTHETIC_STORYBOARD_ROUTE_ID,
  mediaWorkspaceRequestSchema,
  parseModelStoryboardPlan,
  planStoryDeterministic,
  storyboardGenerateRequestSchema,
  storyboardJoinRequestSchema,
  storyboardPlanRequestSchema,
  storyboardRefSchema,
  storyboardUpdateShotsRequestSchema,
  validateStoryboardShots,
  VIDEO_STORYBOARD_MAX_TOTAL_SECONDS,
  type StoryboardShot,
  type VideoStoryboard,
} from "@orvlet/shared";
import { createServiceLogger } from "../logger/serviceLogger.js";
import type { LoadedCommandRoutes } from "../movie-projects/movieCommandRoutes.js";
import { locateMovieTools, sha256OfFile, type MovieTools } from "../movie-projects/movieMedia.js";
import type { MovieRoute } from "../movie-projects/movieRoutes.js";
import { createSyntheticStoryboardRoute, type StoryboardChatPlanner } from "./storyboardMedia.js";
import { runStoryboardGeneration, runStoryboardJoin } from "./storyboardRunner.js";
import {
  admitStoryboardWorkspace,
  deleteStoryboardDir,
  listStoryboardRecords,
  loadStoryboardRecord,
  resolveExistingWorkspaceFile,
  saveStoryboardRecord,
} from "./storyboardStore.js";
import type { IVideoStoryboardService, StoryboardActionResult, StoryboardRouteView } from "./videoStoryboards.js";

const logger = createServiceLogger("video-storyboards");

export interface VideoStoryboardHostOptions {
  /** User's local video model command routes (`<data>/movie-routes/v1/routes.json`). */
  commandRoutes?: () => Promise<LoadedCommandRoutes>;
  /** Optional local chat model planner (Orvlet Engine loopback). */
  planner?: StoryboardChatPlanner;
  /** FFmpeg and ffprobe locator (default: found on this machine). */
  tools?: () => Promise<MovieTools>;
  /** True on a Host attached next to a remote workspace; false on the window's local Host. */
  ownsRemoteWorkspaces?: boolean;
  onWarning?: (message: string) => void;
  now?: () => Date;
}

export type VideoStoryboardHost = IVideoStoryboardService & {
  disposeAll(): void;
  disposeAllAndWait(): Promise<void>;
};

interface ResolvedStoryboardRoute {
  view: StoryboardRouteView;
  route: MovieRoute;
}

function clearError(storyboard: VideoStoryboard): VideoStoryboard {
  const { error: _error, ...rest } = storyboard;
  return rest;
}

export function createVideoStoryboardHost(options: VideoStoryboardHostOptions = {}): VideoStoryboardHost {
  const ownsRemoteWorkspaces = options.ownsRemoteWorkspaces === true;
  const getTools = options.tools ?? locateMovieTools;
  const now = options.now ?? (() => new Date());
  const activeRuns = new Map<string, { controller: AbortController; done: Promise<void> }>();

  const runKey = (workspaceIdentity: string, storyboardId: string) => `${workspaceIdentity}\u0000${storyboardId}`;

  async function resolveRoutes(): Promise<ResolvedStoryboardRoute[]> {
    const entries: ResolvedStoryboardRoute[] = [];
    const synthetic = createSyntheticStoryboardRoute(getTools);
    const syntheticCheck = await synthetic.available().catch((error: unknown) => ({ ok: false as const, reason: String(error) }));
    entries.push({
      route: synthetic,
      view: {
        routeId: synthetic.info.id,
        label: synthetic.info.label,
        kind: "local",
        model: synthetic.info.model ?? synthetic.info.id,
        generative: false,
        maxClipSeconds: synthetic.info.maxClipSeconds,
        supportsLastFrameConditioning: true,
        available: syntheticCheck.ok,
        ...(syntheticCheck.ok ? {} : { reason: syntheticCheck.reason }),
      },
    });
    if (options.commandRoutes) {
      const loaded = await options.commandRoutes().catch((error: unknown) => ({ routes: [], problem: String(error) }) as LoadedCommandRoutes);
      if (loaded.problem) options.onWarning?.(loaded.problem);
      for (const route of loaded.routes) {
        if (route.info.kind !== "local" || route.info.traits?.videoModel !== true) continue;
        const supportsConditioning = route.info.traits.referenceImages === true;
        const check = await route.available().catch((error: unknown) => ({ ok: false as const, reason: String(error) }));
        const available = check.ok && supportsConditioning;
        const reason = !check.ok
          ? check.reason
          : !supportsConditioning
            ? "This route does not accept a first-frame reference image for last-frame continuity conditioning."
            : undefined;
        entries.push({
          route,
          view: {
            routeId: `local:command:${route.info.id}`,
            label: route.info.label,
            kind: "local",
            model: route.info.model ?? route.info.id,
            generative: true,
            maxClipSeconds: route.info.maxClipSeconds,
            supportsLastFrameConditioning: supportsConditioning,
            available,
            ...(reason ? { reason } : {}),
          },
        });
      }
    }
    return entries;
  }

  function registerRun(key: string, runner: (signal: AbortSignal) => Promise<void>): void {
    const controller = new AbortController();
    const done = runner(controller.signal)
      .catch((error: unknown) => {
        logger.warn("storyboard background run ended with error", { key, message: error instanceof Error ? error.message : String(error) });
      })
      .finally(() => {
        if (activeRuns.get(key)?.controller === controller) activeRuns.delete(key);
      });
    activeRuns.set(key, { controller, done });
  }

  return {
    async listRoutes(request) {
      const parsed = mediaWorkspaceRequestSchema.parse(request);
      await admitStoryboardWorkspace(parsed.workspace, ownsRemoteWorkspaces);
      return (await resolveRoutes()).map((entry) => entry.view);
    },

    async listPlannerModels(request) {
      const parsed = mediaWorkspaceRequestSchema.parse(request);
      await admitStoryboardWorkspace(parsed.workspace, ownsRemoteWorkspaces);
      if (!options.planner) return [];
      return await options.planner.listModels().catch(() => []);
    },

    async list(request) {
      const parsed = mediaWorkspaceRequestSchema.parse(request);
      const ws = await admitStoryboardWorkspace(parsed.workspace, ownsRemoteWorkspaces);
      return listStoryboardRecords(ws.root, ws.workspaceIdentity);
    },

    async get(request) {
      const parsed = storyboardRefSchema.parse(request);
      const ws = await admitStoryboardWorkspace(parsed.workspace, ownsRemoteWorkspaces);
      return loadStoryboardRecord(ws.root, parsed.storyboardId, ws.workspaceIdentity);
    },

    async plan(request): Promise<StoryboardActionResult> {
      const parsed = storyboardPlanRequestSchema.parse(request);
      const ws = await admitStoryboardWorkspace(parsed.workspace, ownsRemoteWorkspaces);
      const routes = await resolveRoutes();
      const chosenRoute = parsed.routeId
        ? routes.find((entry) => entry.view.routeId === parsed.routeId)
        : routes.find((entry) => entry.view.available && entry.view.generative) ?? routes.find((entry) => entry.view.available);
      if (parsed.routeId && !chosenRoute) {
        return { ok: false, code: "unknown-route", message: `No storyboard route named "${parsed.routeId}" is configured.` };
      }
      const routeId = chosenRoute?.view.routeId ?? LOCAL_SYNTHETIC_STORYBOARD_ROUTE_ID;
      const effectiveMaxShot = Math.min(parsed.maxShotSeconds ?? 30, chosenRoute?.view.maxClipSeconds ?? 30);
      const planOptions = {
        ...(parsed.targetDurationSeconds !== undefined ? { targetDurationSeconds: parsed.targetDurationSeconds } : {}),
        maxShotSeconds: effectiveMaxShot,
        ...(parsed.shotCount !== undefined ? { shotCount: parsed.shotCount } : {}),
      };

      let plannerSource: "model" | "deterministic" = "deterministic";
      let plannerModel: string | undefined;
      let plannerNote: string | undefined;
      let plannedTitle: string | undefined;
      let plannedShots: ReturnType<typeof planStoryDeterministic>["shots"] | undefined;

      if (parsed.plannerModel && options.planner) {
        try {
          const raw = await options.planner.complete({
            model: parsed.plannerModel,
            messages: buildStoryboardPlanMessages(parsed.story, planOptions),
          });
          const modelResult = parseModelStoryboardPlan(raw, planOptions);
          if (modelResult.ok) {
            plannerSource = "model";
            plannerModel = parsed.plannerModel;
            plannedTitle = modelResult.title;
            plannedShots = modelResult.shots;
          } else {
            plannerNote = `Used local deterministic planner because ${parsed.plannerModel} returned an invalid plan: ${modelResult.reason}`;
          }
        } catch (error) {
          plannerNote = `Used local deterministic planner because ${parsed.plannerModel} failed: ${error instanceof Error ? error.message : String(error)}`;
        }
      } else if (parsed.plannerModel && !options.planner) {
        plannerNote = "Local chat planner is not available on this host; used local deterministic planner.";
      }

      if (!plannedShots) {
        const deterministic = planStoryDeterministic(parsed.story, planOptions);
        plannedTitle = deterministic.title;
        plannedShots = deterministic.shots;
      }

      const issues = validateStoryboardShots(plannedShots, {
        maxTotalSeconds: VIDEO_STORYBOARD_MAX_TOTAL_SECONDS,
        maxShotSeconds: effectiveMaxShot,
      });
      if (issues.length > 0) return { ok: false, code: issues[0]!.code, message: issues[0]!.message };

      const timestamp = now().toISOString();
      const storyboard: VideoStoryboard = {
        schema: 1,
        id: `sb_${randomBytes(6).toString("hex")}`,
        workspaceIdentity: ws.workspaceIdentity,
        title: parsed.title?.trim() || plannedTitle || "Untitled storyboard",
        story: parsed.story,
        width: parsed.width ?? 512,
        height: parsed.height ?? 320,
        fps: parsed.fps ?? 24,
        routeId,
        plannerSource,
        ...(plannerModel ? { plannerModel } : {}),
        ...(plannerNote ? { plannerNote } : {}),
        status: "draft",
        shots: createInitialStoryboardShots(plannedShots),
        createdAt: timestamp,
        updatedAt: timestamp,
      };
      await saveStoryboardRecord(ws.root, storyboard);
      return { ok: true, storyboard };
    },

    async updateShots(request): Promise<StoryboardActionResult> {
      const parsed = storyboardUpdateShotsRequestSchema.parse(request);
      const ws = await admitStoryboardWorkspace(parsed.workspace, ownsRemoteWorkspaces);
      if (activeRuns.has(runKey(ws.workspaceIdentity, parsed.storyboardId))) {
        return { ok: false, code: "busy", message: "Wait for the active storyboard render to finish or cancel it before editing shots." };
      }
      const current = await loadStoryboardRecord(ws.root, parsed.storyboardId, ws.workspaceIdentity);
      if (!current) return { ok: false, code: "not-found", message: "Storyboard not found in this project." };
      const issues = validateStoryboardShots(parsed.shots, { maxTotalSeconds: VIDEO_STORYBOARD_MAX_TOTAL_SECONDS });
      if (issues.length > 0) return { ok: false, code: issues[0]!.code, message: issues[0]!.message };

      const existingById = new Map(current.shots.map((shot) => [shot.id, shot]));
      const nextShots: StoryboardShot[] = parsed.shots.map((edit) => {
        const previous = existingById.get(edit.id);
        if (!previous || previous.prompt !== edit.prompt || previous.durationSeconds !== edit.durationSeconds) {
          return {
            ...edit,
            status: "planned",
            continuity: { conditionedFromShotId: null, conditionedFromFramePath: null, conditionedFromFrameSha256: null },
          };
        }
        return { ...previous, title: edit.title, cameraNote: edit.cameraNote, continuityNote: edit.continuityNote };
      });

      const updated: VideoStoryboard = {
        ...clearError(current),
        title: parsed.title?.trim() || current.title,
        routeId: parsed.routeId ?? current.routeId,
        shots: nextShots,
        updatedAt: now().toISOString(),
      };
      await saveStoryboardRecord(ws.root, updated);
      return { ok: true, storyboard: updated };
    },

    async startGeneration(request): Promise<StoryboardActionResult> {
      const parsed = storyboardGenerateRequestSchema.parse(request);
      const ws = await admitStoryboardWorkspace(parsed.workspace, ownsRemoteWorkspaces);
      const key = runKey(ws.workspaceIdentity, parsed.storyboardId);
      if (activeRuns.has(key)) {
        return { ok: false, code: "busy", message: "This storyboard already has a generation or join in progress." };
      }
      const current = await loadStoryboardRecord(ws.root, parsed.storyboardId, ws.workspaceIdentity);
      if (!current) return { ok: false, code: "not-found", message: "Storyboard not found in this project." };

      const routeId = parsed.routeId ?? current.routeId;
      const entry = (await resolveRoutes()).find((item) => item.view.routeId === routeId);
      if (!entry) return { ok: false, code: "unknown-route", message: `Storyboard route "${routeId}" is not configured.` };
      if (!entry.view.available) {
        return { ok: false, code: "route-unavailable", message: `${entry.view.label} is unavailable: ${entry.view.reason ?? "unavailable"}` };
      }

      const issues = validateStoryboardShots(current.shots, {
        maxTotalSeconds: VIDEO_STORYBOARD_MAX_TOTAL_SECONDS,
        maxShotSeconds: entry.view.maxClipSeconds,
      });
      if (issues.length > 0) return { ok: false, code: issues[0]!.code, message: issues[0]!.message };

      let startIndex = 0;
      let endIndex = current.shots.length - 1;
      if (parsed.shotId) {
        const foundIndex = current.shots.findIndex((shot) => shot.id === parsed.shotId);
        if (foundIndex < 0) return { ok: false, code: "unknown-shot", message: `No shot "${parsed.shotId}" in this storyboard.` };
        startIndex = foundIndex;
        endIndex = parsed.cascade ? current.shots.length - 1 : foundIndex;
        if (startIndex > 0) {
          const predecessor = current.shots[startIndex - 1]!;
          if (!predecessor.lastFramePath || !predecessor.lastFrameSha256) {
            return {
              ok: false,
              code: "previous-shot-missing",
              message: `Generate Shot ${startIndex} first so its extracted last frame can condition Shot ${startIndex + 1}.`,
            };
          }
        }
      }

      const initialFrameAbs = parsed.initialFramePath
        ? await resolveExistingWorkspaceFile(ws.root, parsed.initialFramePath, "initial frame image")
        : null;
      const initialFrameSha = initialFrameAbs ? await sha256OfFile(initialFrameAbs) : null;

      const starting: VideoStoryboard = {
        ...clearError(current),
        routeId,
        status: "generating",
        activeShotId: current.shots[startIndex]!.id,
        progressMessage: `Starting generation at shot ${startIndex + 1} of ${current.shots.length}…`,
        updatedAt: now().toISOString(),
      };
      await saveStoryboardRecord(ws.root, starting);

      registerRun(key, (signal) =>
        runStoryboardGeneration({
          root: ws.root,
          starting,
          route: entry.route,
          routeLabel: entry.view.label,
          startIndex,
          endIndex,
          initialFrameAbs,
          initialFrameRel: parsed.initialFramePath ?? null,
          initialFrameSha,
          seedBase: parsed.seedBase ?? 0,
          getTools,
          now,
          signal,
        }),
      );
      return { ok: true, storyboard: starting };
    },

    async joinClip(request): Promise<StoryboardActionResult> {
      const parsed = storyboardJoinRequestSchema.parse(request);
      const ws = await admitStoryboardWorkspace(parsed.workspace, ownsRemoteWorkspaces);
      const key = runKey(ws.workspaceIdentity, parsed.storyboardId);
      if (activeRuns.has(key)) {
        return { ok: false, code: "busy", message: "Wait for the active storyboard operation to finish or cancel it first." };
      }
      const current = await loadStoryboardRecord(ws.root, parsed.storyboardId, ws.workspaceIdentity);
      if (!current) return { ok: false, code: "not-found", message: "Storyboard not found in this project." };
      const issues = validateStoryboardShots(current.shots, { maxTotalSeconds: VIDEO_STORYBOARD_MAX_TOTAL_SECONDS });
      if (issues.length > 0) return { ok: false, code: issues[0]!.code, message: issues[0]!.message };

      const missing = current.shots.filter((shot) => shot.status !== "ready" || !shot.clipPath || !shot.clipSha256);
      if (missing.length > 0) {
        return {
          ok: false,
          code: "shots-not-ready",
          message: `Generate every shot before joining the final clip (${missing.length} shot${missing.length === 1 ? " is" : "s are"} not ready).`,
        };
      }

      const resolvedClips: { shotId: string; clipPath: string; durationSeconds: number; clipSha256: string }[] = [];
      for (const shot of current.shots) {
        const absClip = await resolveExistingWorkspaceFile(ws.root, shot.clipPath!, `clip for shot ${shot.id}`);
        resolvedClips.push({ shotId: shot.id, clipPath: absClip, durationSeconds: shot.durationSeconds, clipSha256: shot.clipSha256! });
      }

      const { activeShotId: _active, ...cleanCurrent } = clearError(current);
      const starting: VideoStoryboard = {
        ...cleanCurrent,
        status: "joining",
        progressMessage: `Joining ${current.shots.length} shots into final clip…`,
        updatedAt: now().toISOString(),
      };
      await saveStoryboardRecord(ws.root, starting);

      registerRun(key, (signal) =>
        runStoryboardJoin({ root: ws.root, starting, resolvedClips, getTools, now, signal }),
      );
      return { ok: true, storyboard: starting };
    },

    async cancel(request): Promise<StoryboardActionResult> {
      const parsed = storyboardRefSchema.parse(request);
      const ws = await admitStoryboardWorkspace(parsed.workspace, ownsRemoteWorkspaces);
      const running = activeRuns.get(runKey(ws.workspaceIdentity, parsed.storyboardId));
      if (running) {
        running.controller.abort();
        await running.done;
      }
      const updated = await loadStoryboardRecord(ws.root, parsed.storyboardId, ws.workspaceIdentity);
      if (!updated) return { ok: false, code: "not-found", message: "Storyboard not found in this project." };
      return { ok: true, storyboard: updated };
    },

    async remove(request) {
      const parsed = storyboardRefSchema.parse(request);
      const ws = await admitStoryboardWorkspace(parsed.workspace, ownsRemoteWorkspaces);
      if (activeRuns.has(runKey(ws.workspaceIdentity, parsed.storyboardId))) {
        return { ok: false, message: "Cancel the active run before deleting this storyboard." };
      }
      await deleteStoryboardDir(ws.root, parsed.storyboardId);
      return { ok: true };
    },

    disposeAll() {
      for (const entry of activeRuns.values()) entry.controller.abort();
    },

    async disposeAllAndWait() {
      const pending = [...activeRuns.values()];
      for (const entry of pending) entry.controller.abort();
      await Promise.allSettled(pending.map((entry) => entry.done));
    },
  };
}
