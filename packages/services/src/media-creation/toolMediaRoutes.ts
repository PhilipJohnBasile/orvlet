// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Media tool routes as media job routes (specs/media-tool-routes.md): a local tool on this Mac, a
// tool on a runner the user owns (an external route whose provider is that machine, reached over
// SSH with a pinned host key), and hybrid routes that chain a local stage into a runner stage.
import {
  MediaToolCancelledError,
  RunnerIdentityChangedError,
  cancelRunnerMediaJob,
  fetchRunnerMediaOutput,
  formatRunnerJobRef,
  parseRunnerJobRef,
  readRunnerMediaJob,
  runLocalMediaTool,
  startRunnerMediaJob,
} from "@orvlet/shared/node/media-tools";
import { stat } from "node:fs/promises";
import { loadMediaToolRoutes } from "@orvlet/shared/node/media-tools";
import { findRunnerEnvironment, runnerEnvironmentPaths, runnerIdentity } from "@orvlet/shared/node/runner-environments";
import type { RunnerTaskHost } from "@orvlet/shared/node/runner-tasks";
import {
  hybridRouteId,
  toolRouteId,
  type HybridRouteConfig,
  type LocalToolRouteConfig,
  type MediaToolModality,
  type RunnerToolRouteConfig,
} from "@orvlet/shared/media-tool-routes";
import {
  MediaResultExpiredError,
  MediaSubmitRejectedError,
  type ExternalMediaRoute,
  type HybridMediaRoute,
  type LocalMediaRoute,
  type MediaCreationRequest,
  type MediaModality,
  type MediaModalityCapability,
  type MediaRoute,
  type MediaRouteOutput,
} from "./mediaCreationTypes.js";

type Modalities = Partial<Record<MediaModality, MediaModalityCapability>>;

function capabilitiesOf(route: LocalToolRouteConfig | RunnerToolRouteConfig): Modalities {
  const modalities: Modalities = {};
  for (const [name, capability] of Object.entries(route.modalities) as [MediaToolModality, MediaModalityCapability | undefined][]) {
    if (capability) modalities[name] = capability;
  }
  return modalities;
}

function toolRequest(request: MediaCreationRequest) {
  return {
    modality: request.modality,
    prompt: request.prompt,
    ...(request.durationSeconds !== undefined ? { durationSeconds: request.durationSeconds } : {}),
    count: request.count ?? 1,
    settings: { ...request.settings },
  };
}

export function createLocalToolMediaRoute(route: LocalToolRouteConfig, options: { env?: NodeJS.ProcessEnv } = {}): LocalMediaRoute {
  return {
    capabilities: {
      routeId: toolRouteId(route),
      kind: "local",
      provider: `${route.label} (this Mac)`,
      model: route.model,
      ...(route.revision ? { revision: route.revision } : {}),
      license: route.license,
      modalities: capabilitiesOf(route),
    },
    async run({ request, signal }) {
      try {
        const result = await runLocalMediaTool({
          route,
          request: { jobId: `local-${Date.now().toString(36)}`, ...toolRequest(request) },
          inputs: request.inputAssets ?? [],
          signal,
          ...(options.env ? { env: options.env } : {}),
        });
        return result.outputs.map((output): MediaRouteOutput => ({ ...output, ...(result.report ? { report: result.report } : {}) }));
      } catch (error) {
        if (error instanceof MediaToolCancelledError) throw new Error("Canceled.");
        throw error;
      }
    },
  };
}

const RESULT_PREFIX = "runner-output:";

/** A result locator: the runner job and the output with the size and SHA-256 the runner listed. */
function resultUrl(jobRef: string, output: { name: string; bytes: number; sha256: string; mime: string }): string {
  return `${RESULT_PREFIX}${JSON.stringify({ job: jobRef, ...output })}`;
}

export function createRunnerToolMediaRoute(route: RunnerToolRouteConfig, host: RunnerTaskHost): ExternalMediaRoute & { readonly timeoutMinutes: number } {
  const reports = new Map<string, Record<string, unknown>>();
  return {
    timeoutMinutes: route.timeoutMinutes,
    capabilities: {
      routeId: toolRouteId(route),
      kind: "external",
      provider: `${route.label} (runner ${route.environment})`,
      model: route.model,
      ...(route.revision ? { revision: route.revision } : {}),
      license: route.license,
      runnerIdentity: route.expectedIdentity,
      modalities: capabilitiesOf(route),
      uploadsInputAssets: true,
      costUnit: "nothing billed by Orvlet (your own machine)",
      estimatedCostPerRequest: 0,
    },
    async submit(request, signal) {
      let prepared = false;
      try {
        const started = await startRunnerMediaJob(host, route, toolRequest(request), request.inputAssets ?? [], {
          signal,
          onPrepared: () => {
            prepared = true;
          },
        });
        return { providerJobId: formatRunnerJobRef(started) };
      } catch (error) {
        // Before the job folder exists nothing can be running: the submission was definitely not accepted.
        if (!prepared || error instanceof RunnerIdentityChangedError) throw new MediaSubmitRejectedError(error instanceof Error ? error.message : String(error));
        throw error;
      }
    },
    async status(providerJobId) {
      const ref = parseRunnerJobRef(providerJobId);
      const job = await readRunnerMediaJob(host, route, ref, firstModality(route));
      switch (job.state) {
        case "running":
          return { status: "running" };
        case "canceled":
          return { status: "canceled" };
        case "missing":
          return { status: "failed", message: `The runner has no folder for job ${ref.id}; it was removed on the runner.` };
        case "failed":
          return { status: "failed", message: job.message };
        case "succeeded":
          if (job.report) reports.set(providerJobId, job.report);
          return { status: "succeeded", resultUrls: job.outputs.map((output) => resultUrl(providerJobId, output)) };
      }
    },
    async cancel(providerJobId) {
      const outcome = (await cancelRunnerMediaJob(host, route, parseRunnerJobRef(providerJobId))).outcome;
      if (outcome === "cancelled") return { confirmed: true };
      if (outcome === "already-finished") return { confirmed: false, message: "The job had already ended on the runner; Refresh imports its result or failure." };
      if (outcome === "missing") return { confirmed: false, message: "The runner has no folder for this job." };
      return { confirmed: false, message: "The runner still shows the tool running after TERM and KILL; cancellation is not confirmed." };
    },
    async download(url) {
      if (!url.startsWith(RESULT_PREFIX)) throw new MediaResultExpiredError("Not a runner result.");
      const parsed = JSON.parse(url.slice(RESULT_PREFIX.length)) as { job: string; name: string; bytes: number; sha256: string; mime: string };
      const ref = parseRunnerJobRef(parsed.job);
      const bytes = await fetchRunnerMediaOutput(host, route, ref, parsed);
      const report = reports.get(parsed.job);
      return { bytes, mime: parsed.mime, fileName: parsed.name, ...(report ? { report } : {}) };
    },
  };
}

/**
 * The modality a runner job's outputs are checked against. Runner tool routes declare one
 * modality each (the route file allows several, but a runner job's status is read without the
 * request, so a route with several modalities checks the first).
 */
function firstModality(route: RunnerToolRouteConfig): MediaToolModality {
  return (Object.keys(route.modalities) as MediaToolModality[]).find((name) => route.modalities[name])!;
}

export function createHybridMediaRoute(config: HybridRouteConfig, first: LocalMediaRoute, second: ExternalMediaRoute): HybridMediaRoute {
  const stageTwo = second.capabilities.modalities[config.modality];
  return {
    capabilities: {
      routeId: hybridRouteId(config),
      kind: "hybrid",
      provider: config.label,
      model: `${first.capabilities.model} → ${second.capabilities.model}`,
      ...(second.capabilities.runnerIdentity ? { runnerIdentity: second.capabilities.runnerIdentity } : {}),
      modalities: stageTwo ? { [config.modality]: { ...stageTwo, acceptsInputAssets: first.capabilities.modalities[config.firstModality]?.acceptsInputAssets ?? false } } : {},
      uploadsInputAssets: true,
      ...(second.capabilities.costUnit ? { costUnit: second.capabilities.costUnit } : {}),
      estimatedCostPerRequest: second.capabilities.estimatedCostPerRequest ?? 0,
      stages: [
        { routeId: first.capabilities.routeId, kind: "local", provider: first.capabilities.provider, model: first.capabilities.model, modality: config.firstModality },
        { routeId: second.capabilities.routeId, kind: "external", provider: second.capabilities.provider, model: second.capabilities.model, modality: config.modality },
      ],
    },
    first,
    firstModality: config.firstModality,
    firstSettings: config.firstSettings,
    second,
  };
}

export type ResolvedRoute = { route: MediaRoute; available: boolean; reason?: string; followMinutes?: number };

/** Adds the route file's local, runner and hybrid routes with their availability (no connection is made). */
export async function addToolRoutes(
  entries: ResolvedRoute[],
  tools: { path: () => string; runnerHost: RunnerTaskHost },
  onWarning?: (message: string) => void,
): Promise<void> {
  const loaded = await loadMediaToolRoutes(tools.path());
  if (loaded.problem) onWarning?.(loaded.problem);
  const byId = new Map<string, ResolvedRoute>(entries.map((entry) => [entry.route.capabilities.routeId, entry]));
  for (const config of loaded.file.routes) {
    let entry: ResolvedRoute;
    if (config.on === "local") {
      let reason: string | undefined;
      try {
        const info = await stat(config.command[0]!);
        if (!info.isFile()) reason = `${config.command[0]} is not a file.`;
      } catch {
        reason = `${config.command[0]} does not exist on this Mac.`;
      }
      entry = { route: createLocalToolMediaRoute(config), available: reason === undefined, ...(reason ? { reason } : {}) };
    } else {
      // Availability reads only the environment file; nothing connects until a job is submitted.
      let reason: string | undefined;
      try {
        const environment = await findRunnerEnvironment(runnerEnvironmentPaths(tools.runnerHost.env).file, config.environment);
        const identity = runnerIdentity(environment);
        if (identity !== config.expectedIdentity) reason = `Runner environment ${config.environment} is now ${identity}, not ${config.expectedIdentity}. Update the route file after checking the machine.`;
      } catch (error) {
        reason = error instanceof Error ? error.message : String(error);
      }
      entry = { route: createRunnerToolMediaRoute(config, tools.runnerHost), available: reason === undefined, ...(reason ? { reason } : {}), followMinutes: config.timeoutMinutes };
    }
    entries.push(entry);
    byId.set(toolRouteId(config), entry);
  }
  for (const config of loaded.file.hybrids) {
    const first = byId.get(config.first);
    const second = byId.get(config.second);
    if (!first || first.route.capabilities.kind !== "local" || !second || second.route.capabilities.kind !== "external") {
      onWarning?.(`Hybrid route ${config.id}: ${config.first} or ${config.second} is not a route of this Host.`);
      continue;
    }
    const hybrid = createHybridMediaRoute(config, first.route as LocalMediaRoute, second.route as ExternalMediaRoute);
    const firstCapability = first.route.capabilities.modalities[config.firstModality];
    const secondCapability = second.route.capabilities.modalities[config.modality];
    const reason = !first.available
      ? `Stage 1: ${first.reason ?? "unavailable"}`
      : !second.available
        ? `Stage 2: ${second.reason ?? "unavailable"}`
        : !firstCapability
          ? `${config.first} does not make ${config.firstModality}.`
          : !secondCapability?.acceptsInputAssets
            ? `${config.second} does not accept the first stage's output as input for ${config.modality}.`
            : undefined;
    entries.push({ route: hybrid, available: reason === undefined, ...(reason ? { reason } : {}), ...(second.followMinutes ? { followMinutes: second.followMinutes } : {}) });
  }
}
