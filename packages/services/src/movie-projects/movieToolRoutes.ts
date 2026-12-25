// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Media tool routes as movie shot generators (specs/movie-projects.md, "Media tool routes"): every
// video-capable route of the user's media route file (specs/media-tool-routes.md), on this Mac or on
// a runner the user owns. A runner shot uploads the prompt and the shot's image references over SSH,
// follows the job on the runner, downloads the clip with its size and SHA-256 checked, and cancels
// the job on the runner when the user cancels the shot.
import { readFile, stat, writeFile } from "node:fs/promises";
import { basename } from "node:path";
import {
  MediaToolCancelledError,
  RunnerIdentityChangedError,
  cancelRunnerMediaJob,
  fetchRunnerMediaOutput,
  loadMediaToolRoutes,
  readRunnerMediaJob,
  runLocalMediaTool,
  startRunnerMediaJob,
  type RunnerMediaJobRef,
  type RunnerMediaJobStatus,
} from "@orvlet/shared/node/media-tools";
import { findRunnerEnvironment, runnerEnvironmentPaths, runnerIdentity } from "@orvlet/shared/node/runner-environments";
import type { RunnerTaskHost } from "@orvlet/shared/node/runner-tasks";
import type { LocalToolRouteConfig, RunnerToolRouteConfig, ToolRouteConfig } from "@orvlet/shared/media-tool-routes";
import type { LoadedCommandRoutes } from "./movieCommandRoutes.js";
import { MovieCancelledError } from "./movieMedia.js";
import type { MovieRoute, MovieShotRequest } from "./movieRoutes.js";

const POLL_MS = 3_000;

/** Movie route ids of media tool routes: `tool-<id>` (this Mac) and `runner-<id>`. */
export function movieToolRouteId(route: ToolRouteConfig): string {
  return `${route.on === "local" ? "tool" : "runner"}-${route.id}`;
}

function shotRequest(request: MovieShotRequest) {
  return {
    modality: "video" as const,
    prompt: request.prompt,
    durationSeconds: request.durationSeconds,
    count: 1,
    settings: { width: request.width, height: request.height, fps: request.fps, seed: request.seed },
  };
}

async function shotInputs(request: MovieShotRequest, accepts: boolean) {
  if (!accepts) return [];
  const inputs = [];
  for (const path of request.referenceImages.slice(0, 2)) inputs.push({ name: basename(path), bytes: new Uint8Array(await readFile(path)) });
  return inputs;
}

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(timer);
      resolve();
    }, { once: true });
  });

function localRoute(config: LocalToolRouteConfig): MovieRoute {
  const video = config.modalities.video!;
  return {
    info: {
      id: movieToolRouteId(config),
      label: `${config.label} (this Mac)`,
      kind: "local",
      maxClipSeconds: video.maxDurationSeconds ?? 10,
      note: config.note || `Runs ${config.model} (${config.license}) through a media tool you set up on this Mac.`,
      traits: { videoModel: true, referenceImages: video.acceptsInputAssets, audio: false },
      configured: true,
      model: config.model,
    },
    async available() {
      const info = await stat(config.command[0]!).catch(() => null);
      return info?.isFile() ? { ok: true } : { ok: false, reason: `${config.command[0]} does not exist on this Mac.` };
    },
    async generate(request) {
      const controller = new AbortController();
      const onAbort = () => controller.abort();
      request.signal?.addEventListener("abort", onAbort, { once: true });
      try {
        const result = await runLocalMediaTool({
          route: config,
          request: { jobId: `movie-${Date.now().toString(36)}`, ...shotRequest(request) },
          inputs: await shotInputs(request, video.acceptsInputAssets),
          signal: controller.signal,
        });
        await writeFile(request.outPath, result.outputs[0]!.bytes);
      } catch (error) {
        if (error instanceof MediaToolCancelledError) throw new MovieCancelledError();
        throw error;
      } finally {
        request.signal?.removeEventListener("abort", onAbort);
      }
    },
  };
}

function runnerRoute(config: RunnerToolRouteConfig, host: RunnerTaskHost): MovieRoute {
  const video = config.modalities.video!;
  return {
    info: {
      id: movieToolRouteId(config),
      label: `${config.label} (runner ${config.environment})`,
      kind: "external",
      maxClipSeconds: video.maxDurationSeconds ?? 10,
      note:
        config.note ||
        `Runs ${config.model} (${config.license}) on ${config.expectedIdentity}, a machine you own, over SSH. The prompt${video.acceptsInputAssets ? " and the shot's image references" : ""} are sent there; the clip comes back with its SHA-256 checked.`,
      traits: { videoModel: true, referenceImages: video.acceptsInputAssets, audio: false },
      configured: true,
      model: config.model,
    },
    async available() {
      try {
        const environment = await findRunnerEnvironment(runnerEnvironmentPaths(host.env).file, config.environment);
        const identity = runnerIdentity(environment);
        return identity === config.expectedIdentity
          ? { ok: true }
          : { ok: false, reason: `Runner environment ${config.environment} is now ${identity}, not ${config.expectedIdentity}.` };
      } catch (error) {
        return { ok: false, reason: error instanceof Error ? error.message : String(error) };
      }
    },
    async generate(request) {
      if (request.signal?.aborted) throw new MovieCancelledError();
      const started = await startRunnerMediaJob(host, config, shotRequest(request), await shotInputs(request, video.acceptsInputAssets), (request.signal ? { signal: request.signal } : {}));
      const ref: RunnerMediaJobRef = { id: started.id, identity: started.identity };
      const deadline = Date.now() + (config.timeoutMinutes + 5) * 60_000;
      for (;;) {
        if (request.signal?.aborted) {
          const outcome = await cancelRunnerMediaJob(host, config, ref).catch(() => ({ outcome: "unknown" }));
          if (outcome.outcome !== "cancelled" && outcome.outcome !== "already-finished") {
            throw new Error(`Cancelled here, but the runner did not confirm that job ${ref.id} stopped (${outcome.outcome}).`);
          }
          throw new MovieCancelledError();
        }
        // A failed read is tolerated until the deadline (specs/media-tool-routes.md: "A failed
        // read keeps the state"); only an identity change refuses at once, since the job is
        // never followed on another machine.
        let status: RunnerMediaJobStatus;
        try {
          status = await readRunnerMediaJob(host, config, ref, "video");
        } catch (error) {
          if (error instanceof RunnerIdentityChangedError) throw error;
          if (Date.now() > deadline) {
            throw new Error(`The runner job ${ref.id} could not be read before its deadline (${error instanceof Error ? error.message : String(error)}); it may still be running on ${ref.identity}.`);
          }
          await sleep(POLL_MS, request.signal);
          continue;
        }
        if (status.state === "succeeded") {
          const output = status.outputs[0]!;
          await writeFile(request.outPath, await fetchRunnerMediaOutput(host, config, ref, output));
          return;
        }
        if (status.state === "failed") throw new Error(status.message);
        if (status.state === "canceled") throw new MovieCancelledError();
        if (status.state === "missing") throw new Error(`The runner has no folder for job ${ref.id}.`);
        if (Date.now() > deadline) throw new Error(`The runner job ${ref.id} did not finish within ${config.timeoutMinutes + 5} minutes; it may still be running on ${ref.identity}.`);
        await sleep(POLL_MS, request.signal);
      }
    },
  };
}

/** The video-capable media tool routes as movie routes, read on every call like the movie route file. */
export async function loadMovieToolRoutes(path: string, host: RunnerTaskHost): Promise<LoadedCommandRoutes> {
  const loaded = await loadMediaToolRoutes(path);
  const routes = loaded.file.routes
    .filter((route) => route.modalities.video)
    .map((route) => (route.on === "local" ? localRoute(route) : runnerRoute(route, host)));
  return { routes, ...(loaded.problem ? { problem: loaded.problem } : {}) };
}

/** Both route files; a problem in either is reported, the other's routes stay offered. */
export function mergeLoadedRoutes(...loaded: LoadedCommandRoutes[]): LoadedCommandRoutes {
  const problems = loaded.map((entry) => entry.problem).filter((problem): problem is string => Boolean(problem));
  return { routes: loaded.flatMap((entry) => entry.routes), ...(problems.length ? { problem: problems.join(" ") } : {}) };
}
