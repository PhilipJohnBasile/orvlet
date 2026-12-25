// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Videos on the Orvlet Engine port (specs/local-video-endpoint.md, "Engine port", row 1630): Main's
// part. The engine relays an OpenAI-shaped `/v1/videos` request (`apiVideos`); Main checks the key
// (the `media` scope and its bound project), parses the request and asks the main windows in focus
// order until one with that project open runs it on its Local Host's media-creation jobs. Main keeps
// no job state: every answer is built from the job record the window returns. Electron-free.
import { randomUUID } from "node:crypto";
import { realpath, stat } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import {
  API_VIDEO_MAX_REQUESTS_PER_MINUTE,
  API_VIDEO_RESULT_JSON_BYTES,
  API_VIDEO_WINDOW_TIMEOUT_MS,
  ApiVideoRequestError,
  apiVideoObject,
  jobIdOfVideo,
  parseApiVideoCreate,
  parseApiVideoPath,
  type ApiVideoJob,
  type ApiVideoWindowRequest,
  type ApiVideoWindowResponse,
  type ApiVideosResult,
  type OrvletEngineApiVideosEvent,
} from "@orvlet/shared/engine-api-videos";
import type { ApiToolWorkspace } from "@orvlet/shared/engine-api-tools";

export interface ApiVideoAccess {
  name: string;
  workspace: ApiToolWorkspace;
}

export interface ApiVideosKeys {
  /** A set, unexpired key with the `media` scope and a bound project, or null. */
  mediaAccess(id: string): Promise<ApiVideoAccess | null>;
}

export interface ApiVideosWindows {
  order(): number[];
  send(windowId: number, request: ApiVideoWindowRequest): boolean;
}

interface Pending {
  windowId: number;
  timer: ReturnType<typeof setTimeout>;
  resolve(response: ApiVideoWindowResponse | null): void;
}

function isInside(root: string, path: string): boolean {
  const inside = relative(root, path);
  return inside !== "" && !inside.startsWith(`..${sep}`) && inside !== ".." && !isAbsolute(inside);
}

export class OrvletEngineApiVideos {
  private readonly pending = new Map<string, Pending>();
  /** Relay ids the engine still waits for (a `cancel` or an engine restart removes them). */
  private readonly live = new Set<string>();
  private readonly requests = new Map<string, number[]>();

  constructor(
    private readonly deps: {
      keys: ApiVideosKeys;
      windows: ApiVideosWindows;
      reply(result: ApiVideosResult): Promise<void>;
      logger: { info(message: string): void; warn(message: string): void };
      now?: () => number;
      timeoutMs?: number;
    },
  ) {}

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private async answer(id: string, status: number, body: unknown): Promise<void> {
    if (!this.live.delete(id)) return;
    let json = JSON.stringify(body);
    if (Buffer.byteLength(json) > API_VIDEO_RESULT_JSON_BYTES) {
      // A long job list is cut to what fits; a single object always fits.
      const value = body as { data?: unknown[] };
      if (Array.isArray(value.data)) {
        const data = [...value.data];
        while (data.length > 0 && Buffer.byteLength(JSON.stringify({ ...value, data, has_more: true })) > API_VIDEO_RESULT_JSON_BYTES) data.pop();
        json = JSON.stringify({ ...value, data, has_more: true });
      } else {
        json = JSON.stringify({ error: { code: "too_large", message: "The answer was too large.", type: "server_error", param: null } });
        status = 500;
      }
    }
    await this.deps.reply({ id, status, json }).catch((error: unknown) => this.deps.logger.warn(`[orvlet-engine] apiVideosResult failed: ${String(error)}`));
  }

  private async refuse(id: string, status: number, code: string, message: string): Promise<void> {
    await this.answer(id, status, { error: { code, message, type: status >= 500 ? "server_error" : "invalid_request_error", param: null } });
  }

  /** Asks the windows in order; the first that has the project open answers. */
  private async ask(request: Omit<ApiVideoWindowRequest, "requestId" | "expiresAt">): Promise<ApiVideoWindowResponse | null> {
    const timeoutMs = this.deps.timeoutMs ?? API_VIDEO_WINDOW_TIMEOUT_MS;
    for (const windowId of this.deps.windows.order()) {
      const requestId = randomUUID();
      const full: ApiVideoWindowRequest = { ...request, requestId, expiresAt: this.now() + timeoutMs };
      const response = await new Promise<ApiVideoWindowResponse | null>((resolve) => {
        const timer = setTimeout(() => {
          this.pending.delete(requestId);
          resolve(null);
        }, timeoutMs);
        this.pending.set(requestId, { windowId, timer, resolve });
        if (!this.deps.windows.send(windowId, full)) {
          clearTimeout(timer);
          this.pending.delete(requestId);
          resolve({ requestId, outcome: "not-here" });
        }
      });
      if (response === null) return null;
      if (response.outcome !== "not-here") return response;
    }
    return { requestId: "", outcome: "not-here" };
  }

  async handle(event: OrvletEngineApiVideosEvent): Promise<void> {
    if (event.op === "cancel") {
      this.live.delete(event.id);
      return;
    }
    const id = event.id;
    this.live.add(id);
    try {
      const access = await this.deps.keys.mediaAccess(event.keyId);
      if (!access) return await this.refuse(id, 403, "permission_denied", "This API key has no media scope or no bound project.");
      const recent = (this.requests.get(event.keyId) ?? []).filter((at) => at > this.now() - 60_000);
      if (recent.length >= API_VIDEO_MAX_REQUESTS_PER_MINUTE) return await this.refuse(id, 429, "rate_limited", "Too many video requests from this key.");
      this.requests.set(event.keyId, [...recent, this.now()]);
      const route = parseApiVideoPath(event.path);
      if (!route) return await this.refuse(id, 404, "not_found", "No such route.");
      const method = event.method.toUpperCase();
      const base = { keyId: event.keyId, keyName: access.name, workspace: access.workspace };
      const jobId = route.videoId ? jobIdOfVideo(route.videoId) : null;
      let op: ApiVideoWindowRequest["op"];
      let create: ApiVideoWindowRequest["create"];
      if (!route.videoId && method === "POST") {
        op = "create";
        create = parseApiVideoCreate(new Uint8Array(Buffer.from(event.body ?? "", "base64")), event.contentType ?? "");
      } else if (!route.videoId && method === "GET") op = "list";
      else if (jobId && !route.action && method === "GET") op = "get";
      else if (jobId && route.action === "content" && method === "GET") op = "get";
      else if (jobId && route.action === "cancel" && method === "POST") op = "cancel";
      else if (jobId && route.action === "retry" && method === "POST") op = "retry";
      else if (jobId && !route.action && method === "DELETE") {
        return await this.refuse(id, 400, "not_supported", "Videos made through the engine are media jobs of the project; remove them in the project's .orvlet/media folder.");
      } else return await this.refuse(id, 405, "method_not_allowed", `${method} is not allowed on ${event.path}.`);
      const response = await this.ask({ ...base, op, ...(jobId ? { jobId } : {}), ...(create ? { create } : {}) });
      if (!this.live.has(id)) return;
      if (response === null) return await this.refuse(id, 504, "timeout", "The Orvlet window did not answer in time.");
      if (response.outcome === "not-here") {
        return await this.refuse(id, 503, "project_not_open", `Open ${access.workspace.name} in Orvlet to make videos from the API.`);
      }
      if (response.outcome === "refused") return await this.refuse(id, response.status ?? 400, response.code ?? "refused", response.message ?? "Refused.");
      if (op === "list") {
        const data = (response.jobs ?? []).map((job) => apiVideoObject(job));
        return await this.answer(id, 200, { object: "list", data, has_more: false, first_id: (data[0]?.id as string | undefined) ?? null, last_id: (data.at(-1)?.id as string | undefined) ?? null });
      }
      const job = response.job;
      if (!job) return await this.refuse(id, 502, "no_job", "The window answered without a job.");
      if (route.action === "content") return await this.content(id, job, route.videoId!, access.workspace);
      return await this.answer(id, 200, apiVideoObject(job));
    } catch (error) {
      if (error instanceof ApiVideoRequestError) return await this.refuse(id, error.status, error.code, error.message);
      this.deps.logger.warn(`[orvlet-engine] apiVideos failed: ${error instanceof Error ? error.message : String(error)}`);
      return await this.refuse(id, 500, "internal", "The video request failed in Orvlet.");
    }
  }

  /** The finished clip: the job's MP4 artifact inside the bound project's `.orvlet/media/`. */
  private async content(id: string, job: ApiVideoJob, videoId: string, workspace: ApiToolWorkspace): Promise<void> {
    if (job.state !== "succeeded") return this.refuse(id, 409, "video_not_ready", `The video is ${apiVideoObject(job).status as string}; download it when it is completed.`);
    const artifact = job.artifacts.find((entry) => entry.mime === "video/mp4");
    if (!artifact) return this.refuse(id, 404, "not_found", "The job has no video file.");
    try {
      const root = await realpath(workspace.workspacePath);
      const file = await realpath(join(root, artifact.path));
      const info = await stat(file);
      if (!isInside(join(root, ".orvlet", "media"), file) || !info.isFile() || !file.toLowerCase().endsWith(".mp4")) {
        return this.refuse(id, 404, "not_found", "The video's file is not in the project's media folder.");
      }
      if (!this.live.delete(id)) return;
      await this.deps.reply({ id, status: 200, file, filename: `${videoId}.mp4` });
    } catch {
      return this.refuse(id, 404, "not_found", "The video's file is gone from the project.");
    }
  }

  /** A window's answer; one for a request that already timed out is dropped. */
  resolve(windowId: number, response: ApiVideoWindowResponse): void {
    const pending = this.pending.get(response.requestId);
    if (!pending || pending.windowId !== windowId) return;
    clearTimeout(pending.timer);
    this.pending.delete(response.requestId);
    pending.resolve(response);
  }

  /** A closed or reloaded window answers nothing more. */
  forgetWindow(windowId: number): void {
    for (const [requestId, pending] of this.pending) {
      if (pending.windowId !== windowId) continue;
      clearTimeout(pending.timer);
      this.pending.delete(requestId);
      pending.resolve({ requestId, outcome: "not-here" });
    }
  }

  /** A restarted or stopped engine waits for nothing it asked before. */
  reset(): void {
    this.live.clear();
  }
}
