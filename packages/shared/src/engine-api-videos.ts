// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Videos on the Orvlet Engine's own port (specs/local-video-endpoint.md, "Engine port", row 1630):
 * the engine's `apiVideos` event, Main's answer, the Main ↔ window messages and the OpenAI-shaped
 * request and video object. The engine relays the HTTP request; Main parses it and asks a window of
 * the key's project to run it as a media-creation job on that project's Local Host. No key text ever
 * appears here (keys are named by id and the user's name for them).
 */
import { z } from "zod";
import { apiToolWorkspaceSchema } from "./engine-api-tools.js";

const keyId = z.string().regex(/^uk_[0-9a-f]{16}$/u);
const relayId = z.string().regex(/^av_[0-9a-f]{24}$/u);

/** A window must answer within this; Main then answers the engine with 504. */
export const API_VIDEO_WINDOW_TIMEOUT_MS = 60_000;
/** Every `apiVideosResult` JSON body stays under this (the engine's control line limit is 64 KiB). */
export const API_VIDEO_RESULT_JSON_BYTES = 48 * 1024;
/** Requests a minute per key. */
export const API_VIDEO_MAX_REQUESTS_PER_MINUTE = 120;

/** engine → Main (`event apiVideos`). `body` is base64 (at most 4 MiB before encoding). */
export const orvletEngineApiVideosEventSchema = z
  .object({
    type: z.literal("event"),
    event: z.literal("apiVideos"),
    apiVideos: z.discriminatedUnion("op", [
      z
        .object({
          id: relayId,
          op: z.literal("http"),
          keyId,
          method: z.string().min(1).max(16),
          path: z.string().min(1).max(256),
          query: z.string().max(1_024).optional(),
          contentType: z.string().max(512).optional(),
          body: z.string().max(6 * 1024 * 1024).optional(),
        })
        .strict(),
      z.object({ id: relayId, op: z.literal("cancel") }).strict(),
    ]),
  })
  .strict();
export type OrvletEngineApiVideosEvent = z.infer<typeof orvletEngineApiVideosEventSchema>["apiVideos"];

/** Main → engine (`apiVideosResult`): a JSON body, or the finished clip's absolute path to stream. */
export interface ApiVideosResult {
  id: string;
  status: number;
  json?: string;
  file?: string;
  filename?: string;
}

/** What a create asks for, after parsing (OpenAI fields plus Orvlet's window settings). */
export const apiVideoCreateSchema = z
  .object({
    prompt: z.string().trim().min(1).max(4_000),
    model: z.string().min(1).max(200).optional(),
    seconds: z.number().positive().max(120).optional(),
    width: z.number().int().min(64).max(1920),
    height: z.number().int().min(64).max(1920),
    fps: z.number().int().min(8).max(60).optional(),
    seed: z.number().int().min(0).max(2_147_483_000).optional(),
    overlapFrames: z.number().int().min(1).max(512).optional(),
    blendFrames: z.number().int().min(0).max(512).optional(),
    windowFrames: z.number().int().min(2).max(1_025).optional(),
  })
  .strict();
export type ApiVideoCreate = z.infer<typeof apiVideoCreateSchema>;

/** Main → window: one operation on the key's project's media jobs. */
export const apiVideoWindowRequestSchema = z
  .object({
    requestId: z.string().uuid(),
    op: z.enum(["create", "list", "get", "cancel", "retry"]),
    keyId,
    keyName: z.string().min(1).max(64),
    workspace: apiToolWorkspaceSchema,
    /** The media job (`get`, `cancel`, `retry`). */
    jobId: z.string().uuid().optional(),
    create: apiVideoCreateSchema.optional(),
    /** Milliseconds since 1970 after which the answer is no longer wanted. */
    expiresAt: z.number().int().nonnegative(),
  })
  .strict();
export type ApiVideoWindowRequest = z.infer<typeof apiVideoWindowRequestSchema>;

/** The parts of a media job record the answer needs (the Host's record passes through, checked). */
export const apiVideoJobSchema = z
  .object({
    jobId: z.string().uuid(),
    workspaceIdentity: z.string(),
    workspacePath: z.string(),
    routeId: z.string(),
    model: z.string(),
    modality: z.string(),
    prompt: z.string(),
    durationSeconds: z.number().optional(),
    settings: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])),
    state: z.string(),
    message: z.string().optional(),
    failureCode: z.string().optional(),
    progress: z
      .object({
        percent: z.number(),
        estimatedSecondsRemaining: z.number().nullable(),
        step: z.string().optional(),
        windows: z.unknown().optional(),
      })
      .passthrough()
      .optional(),
    artifacts: z.array(z.object({ path: z.string(), bytes: z.number(), sha256: z.string(), mime: z.string() }).passthrough()),
    createdAt: z.number(),
    updatedAt: z.number(),
  })
  .passthrough();
export type ApiVideoJob = z.infer<typeof apiVideoJobSchema>;

/** window → Main. `not-here`: this window does not have the key's project open. */
export const apiVideoWindowResponseSchema = z
  .object({
    requestId: z.string().uuid(),
    outcome: z.enum(["done", "refused", "not-here"]),
    job: apiVideoJobSchema.optional(),
    jobs: z.array(apiVideoJobSchema).max(200).optional(),
    /** A refusal's HTTP status and code (400 no_local_video_model, 404 not_found, …). */
    status: z.number().int().min(400).max(599).optional(),
    code: z.string().max(64).optional(),
    message: z.string().max(2_000).optional(),
  })
  .strict();
export type ApiVideoWindowResponse = z.infer<typeof apiVideoWindowResponseSchema>;

export class ApiVideoRequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/** The OpenAI video id of a media job, and back. */
export function videoIdOfJob(jobId: string): string {
  return `video_${jobId.replace(/-/gu, "")}`;
}
export function jobIdOfVideo(videoId: string): string | null {
  const match = /^video_([0-9a-f]{8})([0-9a-f]{4})([0-9a-f]{4})([0-9a-f]{4})([0-9a-f]{12})$/u.exec(videoId);
  return match ? match.slice(1).join("-") : null;
}

interface FormPart {
  name: string;
  filename?: string;
  data: Uint8Array;
}

function indexOf(haystack: Uint8Array, needle: Uint8Array, from: number): number {
  outer: for (let i = from; i <= haystack.length - needle.length; i += 1) {
    for (let j = 0; j < needle.length; j += 1) if (haystack[i + j] !== needle[j]) continue outer;
    return i;
  }
  return -1;
}

/** A small multipart/form-data reader for the create fields (OpenAI SDKs send forms). */
export function parseVideoMultipart(body: Uint8Array, contentType: string): FormPart[] {
  const boundary = /boundary=(?:"([^"]+)"|([^;]+))/iu.exec(contentType);
  const marker = boundary?.[1] ?? boundary?.[2];
  if (!marker) throw new ApiVideoRequestError(400, "invalid_request", "multipart/form-data needs a boundary.");
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const delimiter = encoder.encode(`--${marker.trim()}`);
  const separator = encoder.encode("\r\n\r\n");
  const parts: FormPart[] = [];
  let position = indexOf(body, delimiter, 0);
  while (position >= 0) {
    const start = position + delimiter.length;
    if (body[start] === 45 && body[start + 1] === 45) break;
    const next = indexOf(body, delimiter, start);
    if (next < 0) break;
    const part = body.subarray(start + 2, next - 2);
    const split = indexOf(part, separator, 0);
    if (split >= 0) {
      const head = decoder.decode(part.subarray(0, split));
      const disposition = /content-disposition:[^\r\n]*name="([^"]*)"(?:;\s*filename="([^"]*)")?/iu.exec(head);
      if (disposition) parts.push({ name: disposition[1]!, ...(disposition[2] !== undefined ? { filename: disposition[2] } : {}), data: part.subarray(split + 4) });
    }
    position = next;
  }
  return parts;
}

function numberField(value: unknown, name: string): number | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  const parsed = typeof value === "number" ? value : Number(String(value));
  if (!Number.isFinite(parsed)) throw new ApiVideoRequestError(400, "invalid_request", `${name} must be a number.`);
  return parsed;
}

const KNOWN_FIELDS = new Set(["prompt", "model", "seconds", "size", "seed", "fps", "overlap_frames", "blend_frames", "window_frames", "input_reference"]);

/**
 * The create request from a JSON body or a form, as `orvlet serve` reads it
 * (specs/local-video-endpoint.md, "Routes"). An `input_reference` is refused here: the engine port
 * hands the job to the project's media jobs, which take references only from project files.
 */
export function parseApiVideoCreate(body: Uint8Array, contentType: string): ApiVideoCreate {
  let fields: Record<string, unknown> = {};
  if (/^multipart\/form-data/iu.test(contentType)) {
    for (const part of parseVideoMultipart(body, contentType)) fields[part.name] = part.filename !== undefined ? { file: part.filename } : new TextDecoder().decode(part.data);
  } else {
    try {
      fields = JSON.parse(new TextDecoder().decode(body) || "{}") as Record<string, unknown>;
    } catch {
      throw new ApiVideoRequestError(400, "invalid_request", "The body is not valid JSON.");
    }
    if (typeof fields !== "object" || fields === null || Array.isArray(fields)) throw new ApiVideoRequestError(400, "invalid_request", "The body must be a JSON object.");
  }
  const unknown = Object.keys(fields).filter((key) => !KNOWN_FIELDS.has(key));
  if (unknown.length > 0) throw new ApiVideoRequestError(400, "invalid_request", `Unknown field ${unknown[0]}.`);
  if (fields.input_reference !== undefined) {
    throw new ApiVideoRequestError(400, "reference_not_supported", "input_reference is not taken on the engine port: put the image in the project and use Settings, Media, or orvlet serve.");
  }
  const prompt = typeof fields.prompt === "string" ? fields.prompt.trim() : "";
  if (!prompt || [...prompt].length > 4_000) throw new ApiVideoRequestError(400, "invalid_prompt", "prompt is required (at most 4000 characters).");
  const size = /^(\d{2,4})x(\d{2,4})$/u.exec(typeof fields.size === "string" && fields.size ? fields.size : "512x320");
  const width = Number(size?.[1]);
  const height = Number(size?.[2]);
  if (!size || width < 64 || height < 64 || width > 1920 || height > 1920 || width % 2 || height % 2) {
    throw new ApiVideoRequestError(400, "invalid_size", "size must be WIDTHxHEIGHT with even sides from 64 to 1920.");
  }
  const optional = {
    seconds: numberField(fields.seconds, "seconds"),
    seed: numberField(fields.seed, "seed"),
    fps: numberField(fields.fps, "fps"),
    overlapFrames: numberField(fields.overlap_frames, "overlap_frames"),
    blendFrames: numberField(fields.blend_frames, "blend_frames"),
    windowFrames: numberField(fields.window_frames, "window_frames"),
  };
  const candidate: Record<string, unknown> = { prompt, width, height };
  if (typeof fields.model === "string" && fields.model) candidate.model = fields.model;
  for (const [key, value] of Object.entries(optional)) if (value !== undefined) candidate[key] = value;
  const parsed = apiVideoCreateSchema.safeParse(candidate);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new ApiVideoRequestError(400, "invalid_request", `${issue?.path.join(".") || "request"}: ${issue?.message ?? "invalid"}`);
  }
  return parsed.data;
}

const STATUS: Record<string, "queued" | "in_progress" | "completed" | "failed"> = {
  queued: "queued", submitting: "queued", running: "in_progress", canceling: "in_progress", succeeded: "completed",
  failed: "failed", canceled: "failed", interrupted: "failed", "timed-out": "failed", "submission-unknown": "failed",
};

/** The OpenAI video object of a media job; Orvlet's details (job, plan, windows) under `orvlet`. */
export function apiVideoObject(job: ApiVideoJob): Record<string, unknown> {
  const status = STATUS[job.state] ?? "failed";
  const width = job.settings.width;
  const height = job.settings.height;
  const progress = status === "completed" ? 100 : Math.max(0, Math.min(99, Math.round(job.progress?.percent ?? 0)));
  const error = status !== "failed"
    ? null
    : { code: job.state === "canceled" ? "cancelled" : job.state === "interrupted" ? "interrupted" : (job.failureCode ?? "failed"), message: job.message ?? `The job ended ${job.state}.` };
  return {
    id: videoIdOfJob(job.jobId),
    object: "video",
    model: job.model,
    status,
    progress,
    created_at: Math.floor(job.createdAt / 1000),
    completed_at: status === "completed" ? Math.floor(job.updatedAt / 1000) : null,
    expires_at: null,
    prompt: job.prompt,
    seconds: job.durationSeconds !== undefined ? String(job.durationSeconds) : null,
    size: typeof width === "number" && typeof height === "number" ? `${width}x${height}` : null,
    remixed_from_video_id: null,
    error,
    orvlet: {
      jobId: job.jobId,
      routeId: job.routeId,
      state: job.state,
      estimatedSecondsRemaining: job.progress?.estimatedSecondsRemaining ?? null,
      ...(job.progress?.step ? { step: job.progress.step } : {}),
      ...(job.progress?.windows ? { windows: job.progress.windows } : {}),
      artifacts: job.artifacts.map((artifact) => ({ path: artifact.path, bytes: artifact.bytes, sha256: artifact.sha256, mime: artifact.mime })),
    },
  };
}

/** The route the engine port relays: `/v1/videos`, `/v1/videos/{id}` and its `content|cancel|retry`. */
export function parseApiVideoPath(path: string): { videoId?: string; action?: "content" | "cancel" | "retry" } | null {
  const match = /^\/v1\/videos(?:\/(video_[0-9a-f]{32})(?:\/(content|cancel|retry))?)?\/?$/u.exec(path);
  if (!match) return null;
  return { ...(match[1] ? { videoId: match[1] } : {}), ...(match[2] ? { action: match[2] as "content" | "cancel" | "retry" } : {}) };
}
