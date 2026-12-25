/**
 * Videos through the Engine API (specs/local-video-endpoint.md, "Engine port", row 1630): this
 * window's answer to Main's video requests for an API key's project. The job runs on this window's
 * Local Host media-creation service like a job submitted in Settings → Media → Create; the key's
 * `media` scope is the user's permission for it. Renders nothing.
 */
import { useCallback, useEffect, useRef } from "react";
import type { IMediaCreationService, MediaRouteView } from "@orvlet/services";
import type { ApiVideoJob, ApiVideoWindowRequest, ApiVideoWindowResponse } from "@orvlet/shared";
import { useAgentManagerProjects } from "@/agent-manager/useAgentManagerData.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import { findApiToolProject } from "./apiToolApprovals.js";

const COMMAND_PREFIX = "local:command:";

/** The local video route a create names (`model`), or the only one; else why not. */
export function chooseVideoRoute(routes: readonly MediaRouteView[], model: string | undefined):
  { ok: true; routeId: string } | { ok: false; code: string; message: string } {
  const candidates = routes.filter((route) => route.kind === "local" && route.available && route.modalities.video);
  if (candidates.length === 0) {
    return { ok: false, code: "no_local_video_model", message: "No local video model is available in this project's media routes. Declare one as a local command route with traits.videoModel (specs/movie-projects.md, \"Command routes\"); nothing is sent to a hosted service." };
  }
  const chosen = model
    ? candidates.find((route) => route.routeId === model || route.routeId === `${COMMAND_PREFIX}${model}` || route.model === model)
    : candidates.length === 1 ? candidates[0] : undefined;
  if (!chosen) {
    const names = candidates.map((route) => route.routeId.startsWith(COMMAND_PREFIX) ? route.routeId.slice(COMMAND_PREFIX.length) : route.routeId).join(", ");
    return { ok: false, code: "model_not_found", message: `${model ? `No local video model "${model}".` : "Several local video models are available; name one as model."} Available: ${names}.` };
  }
  return { ok: true, routeId: chosen.routeId };
}

/** Runs one request on the media service; never throws. */
export async function runApiVideoRequest(service: IMediaCreationService, request: ApiVideoWindowRequest): Promise<ApiVideoWindowResponse> {
  const workspace = {
    workspacePath: request.workspace.workspacePath,
    ...(request.workspace.workspaceIdentity ? { workspaceIdentity: request.workspace.workspaceIdentity } : {}),
  };
  const refused = (status: number, code: string, message: string): ApiVideoWindowResponse => ({ requestId: request.requestId, outcome: "refused", status, code, message: message.slice(0, 2_000) });
  const done = (job: unknown): ApiVideoWindowResponse => ({ requestId: request.requestId, outcome: "done", job: job as ApiVideoJob });
  try {
    if (request.op === "create") {
      const create = request.create;
      if (!create) return refused(400, "invalid_request", "A create needs a prompt.");
      const route = chooseVideoRoute(await service.listRoutes({ workspace }), create.model);
      if (!route.ok) return refused(400, route.code, route.message);
      const settings: Record<string, number> = { width: create.width, height: create.height };
      for (const key of ["fps", "seed", "overlapFrames", "blendFrames", "windowFrames"] as const) {
        const value = create[key];
        if (value !== undefined) settings[key] = value;
      }
      const result = await service.submit({ workspace, routeId: route.routeId, modality: "video", prompt: create.prompt, durationSeconds: create.seconds ?? 4, settings });
      return result.ok ? done(result.job) : refused(400, result.code, result.message);
    }
    if (request.op === "list") {
      const jobs = (await service.list({ workspace })).filter((job) => job.modality === "video");
      return { requestId: request.requestId, outcome: "done", jobs: jobs.slice(0, 200) as unknown as ApiVideoJob[] };
    }
    if (!request.jobId) return refused(400, "invalid_request", "The request names no video.");
    const ref = { workspace, jobId: request.jobId };
    const current = await service.get(ref);
    if (!current || current.modality !== "video") return refused(404, "not_found", "No such video in this project.");
    if (request.op === "get") return done(current);
    if (request.op === "cancel") return done((await service.cancel(ref)) ?? current);
    const retried = await service.retry(ref);
    return retried.ok ? done(retried.job) : refused(409, "not_retryable", retried.message);
  } catch (error) {
    return refused(500, "internal", error instanceof Error ? error.message : String(error));
  }
}

export function ApiVideoHost() {
  const platform = useOptionalPlatform();
  const baseServices = useOptionalBaseWorkspaceServices();
  const { intl } = useOrvletIntl();
  const projects = useAgentManagerProjects(intl.formatMessage({ id: "workspaceSidebar.conversationsSection" }));
  const projectsRef = useRef(projects);
  projectsRef.current = projects;
  const servicesRef = useRef(baseServices);
  servicesRef.current = baseServices;

  const handle = useCallback(
    async (request: ApiVideoWindowRequest) => {
      const service = servicesRef.current?.mediaCreationService;
      // Only a window that has the key's (local) project open answers; Main asks the next one.
      if (!service || !findApiToolProject(projectsRef.current, request.workspace)) {
        platform?.respondApiVideoRequest?.({ requestId: request.requestId, outcome: "not-here" });
        return;
      }
      const response = await runApiVideoRequest(service, request);
      logger.info(`[api-videos] ${request.op} for key ${request.keyId}: ${response.outcome}${response.code ? ` (${response.code})` : ""}`);
      platform?.respondApiVideoRequest?.(response);
    },
    [platform],
  );

  useEffect(() => {
    if (!platform?.onApiVideoRequest || !platform.reportApiVideoHostReady) return;
    const unsubscribe = platform.onApiVideoRequest((request) => void handle(request));
    platform.reportApiVideoHostReady();
    return unsubscribe;
  }, [handle, platform]);

  return null;
}
