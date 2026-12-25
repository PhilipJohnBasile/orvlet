// The Local Host's finishing service (specs/media-finishing.md, "Local Host service" and "Model
// routes"): one in-memory job table per Host, sources and exports confined to the project, model
// routes read from the user's route file on every call.
import { randomUUID } from "node:crypto";
import { access, constants, readFile, realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { z } from "zod";
import { isRemoteWorkspaceIdentity, mediaWorkspaceRefSchema, type MediaWorkspaceRef } from "@orvlet/shared";
import type { FinishingJobView, FinishingRouteView, IMediaFinishingService } from "./finishing.js";
import { listFinishingHistory, runFinishingJob, verifyFinishedExport } from "./job.js";
import { locateMovieTools } from "../movie-projects/movieMedia.js";
import { FinishingOperationSchema, FinishingRouteSchema, type FinishingRoute } from "./types.js";

type ModelRoute = Extract<FinishingRoute, { kind: "model" }>;
const LOCAL_ROUTE_ID = "local:ffmpeg";

const routesFileSchema = z
  .object({ schema: z.literal(1), routes: z.array(FinishingRouteSchema).max(20) })
  .strict()
  .superRefine((file, context) => {
    const seen = new Set<string>();
    for (const route of file.routes) {
      if (route.kind !== "model") {
        context.addIssue({ code: "custom", message: "Only model routes are declared in this file." });
        continue;
      }
      if (seen.has(route.id)) context.addIssue({ code: "custom", message: `Route id ${route.id} is repeated.` });
      seen.add(route.id);
      if (!isAbsolute(route.executable) || !isAbsolute(route.model.weights)) {
        context.addIssue({ code: "custom", message: `Route ${route.id}: the executable and weights must be absolute paths.` });
      }
    }
  });

/** Reads the user's model routes on every call; a missing file is not a problem, a bad one offers none. */
export async function loadFinishingModelRoutes(file: string): Promise<{ routes: ModelRoute[]; problem?: string }> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { routes: [] };
    return { routes: [], problem: `The finishing route file could not be read: ${(error as Error).message}` };
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { routes: [], problem: "The finishing route file is not valid JSON, so no model routes are offered." };
  }
  const parsed = routesFileSchema.safeParse(value);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return { routes: [], problem: `The finishing route file is invalid (${issue?.path.join(".") || "root"}: ${issue?.message ?? "unknown"}).` };
  }
  return { routes: parsed.data.routes as ModelRoute[] };
}

function isInside(root: string, path: string): boolean {
  const inside = relative(root, path);
  return inside === "" || (!inside.startsWith(`..${sep}`) && inside !== ".." && !isAbsolute(inside));
}

export interface FinishingHostOptions {
  /** `<data>/media-routes/v1/finishing-routes.json`. */
  routesFile: () => string;
  /** FFmpeg and FFprobe; default: found on this Mac like movie projects do. */
  tools?: () => Promise<{ ffmpeg: string; ffprobe: string }>;
  onWarning?: (message: string) => void;
  now?: () => number;
  /**
   * True on a Host that runs next to a remote workspace (`desktop-attached-remote`): it owns the
   * files behind remote identities. The window's local Host leaves this false and refuses them.
   */
  ownsRemoteWorkspaces?: boolean;
}

export type FinishingHost = IMediaFinishingService & { disposeAll(): void };

export function createFinishingHost(options: FinishingHostOptions): FinishingHost {
  const now = options.now ?? Date.now;
  const tools = options.tools ?? locateMovieTools;
  const jobs = new Map<string, { key: string; view: FinishingJobView; controller: AbortController; done: Promise<void> }>();

  const admit = async (workspace: MediaWorkspaceRef): Promise<{ root: string; key: string }> => {
    const parsed = mediaWorkspaceRefSchema.parse(workspace);
    const identity = parsed.workspaceIdentity?.trim();
    if (identity && !options.ownsRemoteWorkspaces && isRemoteWorkspaceIdentity(identity)) throw new Error("This project is on a remote host; its own Host finishes its media.");
    return { root: await realpath(parsed.workspacePath), key: identity || parsed.workspacePath };
  };

  const insideProject = async (root: string, path: string, what: string): Promise<string> => {
    if (typeof path !== "string" || isAbsolute(path) || path.split(/[\\/]/u).includes("..")) throw new Error(`Give the ${what} relative to the project.`);
    let real: string;
    try {
      real = await realpath(resolve(root, path));
    } catch {
      throw new Error(`The ${what} ${path} was not found in the project.`);
    }
    if (!isInside(root, real)) throw new Error(`The ${what} ${path} resolves outside the project.`);
    return real;
  };

  async function routes(): Promise<{ view: FinishingRouteView; route?: ModelRoute }[]> {
    const found = await tools().catch(() => undefined);
    const entries: { view: FinishingRouteView; route?: ModelRoute }[] = [
      {
        view: {
          id: LOCAL_ROUTE_ID,
          kind: "local",
          label: "FFmpeg filters (this Mac)",
          available: found !== undefined,
          ...(found ? {} : { reason: "ffmpeg and ffprobe were not found on this Mac; install FFmpeg." }),
        },
      },
    ];
    const loaded = await loadFinishingModelRoutes(options.routesFile());
    if (loaded.problem) options.onWarning?.(loaded.problem);
    for (const route of loaded.routes) {
      let reason: string | undefined;
      try {
        await access(route.executable, constants.X_OK);
        if (!(await stat(route.model.weights)).isFile()) reason = `${route.model.weights} is not a file.`;
      } catch {
        reason = `${route.executable} or ${route.model.weights} does not exist.`;
      }
      entries.push({
        route,
        view: {
          id: `model:${route.id}`,
          kind: "model",
          label: route.label,
          available: reason === undefined,
          ...(reason ? { reason } : {}),
          model: { id: route.model.id, license: route.model.license, weightsSha256: route.model.weightsSha256 },
          scales: route.scales,
        },
      });
    }
    return entries;
  }

  const owned = (jobId: string, key: string) => {
    const job = jobs.get(jobId);
    return job && job.key === key ? job : undefined;
  };

  return {
    async listRoutes(request) {
      await admit(request.workspace);
      return (await routes()).map((entry) => entry.view);
    },
    async start(request) {
      const { root, key } = await admit(request.workspace);
      const source = await insideProject(root, request.sourcePath, "source");
      const operations = z.array(FinishingOperationSchema).max(12).parse(request.operations);
      const entry = (await routes()).find((candidate) => candidate.view.id === request.routeId);
      if (!entry) throw new Error(`No finishing route named ${request.routeId}.`);
      if (!entry.view.available) throw new Error(`${entry.view.label} is not available: ${entry.view.reason ?? "unavailable"}`);
      const found = await tools();
      const jobId = randomUUID();
      const controller = new AbortController();
      const base = { jobId, sourcePath: request.sourcePath, routeId: request.routeId, startedAt: now() };
      const record = { key, view: { ...base, state: "running" } as FinishingJobView, controller, done: Promise.resolve() };
      jobs.set(jobId, record);
      record.done = (async () => {
        const result = await runFinishingJob({
          sourcePath: source,
          outputDir: dirname(source),
          operations,
          route: entry.route ?? { kind: "local", ffmpegPath: found.ffmpeg },
          signal: controller.signal,
          probeTools: found,
        }).catch((error: unknown) => ({ ok: false as const, stage: "run" as const, message: error instanceof Error ? error.message : String(error) }));
        record.view = result.ok
          ? {
              ...base,
              state: "succeeded",
              outputPath: relative(root, result.outputPath),
              manifestPath: relative(root, result.manifestPath),
              manifest: result.manifest,
            }
          : {
              ...base,
              state: result.stage === "canceled" ? "canceled" : "failed",
              stage: result.stage,
              message: result.message,
              ...("checks" in result && result.checks ? { checks: result.checks } : {}),
            };
      })();
      return record.view;
    },
    async status(request) {
      const { key } = await admit(request.workspace);
      return owned(request.jobId, key)?.view ?? null;
    },
    async cancel(request) {
      const { key } = await admit(request.workspace);
      const job = owned(request.jobId, key);
      if (!job) return null;
      if (job.view.state === "running") {
        job.controller.abort();
        await job.done;
      }
      return job.view;
    },
    async history(request) {
      const { root } = await admit(request.workspace);
      const folder = request.folder ? await insideProject(root, request.folder, "folder") : root;
      return (await listFinishingHistory(folder)).map((entry) => ({
        ...entry,
        sourcePath: relative(root, entry.sourcePath),
        outputPath: relative(root, entry.outputPath),
        manifestPath: relative(root, entry.manifestPath),
      }));
    },
    async verify(request) {
      const { root } = await admit(request.workspace);
      const manifest = await insideProject(root, request.manifestPath, "manifest");
      const result = await verifyFinishedExport(manifest, (await tools()).ffprobe);
      return { status: result.status, detail: result.detail };
    },
    disposeAll() {
      for (const job of jobs.values()) if (job.view.state === "running") job.controller.abort();
    },
  };
}
