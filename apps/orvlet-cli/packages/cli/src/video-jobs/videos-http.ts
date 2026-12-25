// OpenAI-shaped `/v1/videos` routes of `orvlet serve` (specs/local-video-endpoint.md, row 1630):
// create (JSON or multipart/form-data, as OpenAI clients send it), list, retrieve, download content,
// delete, plus Orvlet's cancel and retry. Every route authenticates the bearer token like the rest
// of the API and is answered by the one job owner, `ServeVideoJobs`.
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { VideoJobError, type CreateVideoInput, type ServeVideoJobs, type VideoJob } from "./video-jobs.js";

const MAX_CREATE_BYTES = 16 * 1024 * 1024;

export interface VideoAuthorizer {
  /** Authenticates the request's bearer token and checks the role it needs; throws a refusal. */
  authorize(request: IncomingMessage, need: "view" | "start"): Promise<{ deviceId: string }>;
}

const HEADERS = { "cache-control": "no-store", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer", "x-frame-options": "DENY" };

function sendJson(response: ServerResponse, status: number, body: unknown, extra: Record<string, string> = {}): void {
  response.writeHead(status, { ...HEADERS, "content-type": "application/json; charset=utf-8", ...extra });
  response.end(JSON.stringify(body));
}

function sendError(response: ServerResponse, status: number, code: string, message: string): void {
  sendJson(response, status, { error: { code, message, type: status >= 500 ? "server_error" : "invalid_request_error", param: null } });
}

async function readBody(request: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += (chunk as Buffer).length;
    if (size > MAX_CREATE_BYTES) throw new VideoJobError(413, "payload_too_large", "The request is larger than 16 MiB.");
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

interface FormPart {
  name: string;
  filename?: string;
  contentType?: string;
  data: Buffer;
}

/** A small multipart/form-data reader for the create fields (bounded by the body limit). */
export function parseMultipart(body: Buffer, contentType: string): FormPart[] {
  const boundary = /boundary=(?:"([^"]+)"|([^;]+))/iu.exec(contentType);
  const marker = boundary?.[1] ?? boundary?.[2];
  if (!marker) throw new VideoJobError(400, "invalid_request", "multipart/form-data needs a boundary.");
  const delimiter = Buffer.from(`--${marker.trim()}`);
  const parts: FormPart[] = [];
  let position = body.indexOf(delimiter);
  while (position >= 0) {
    const start = position + delimiter.length;
    if (body.subarray(start, start + 2).toString() === "--") break;
    const next = body.indexOf(delimiter, start);
    if (next < 0) break;
    const part = body.subarray(start + 2, next - 2);
    const split = part.indexOf("\r\n\r\n");
    if (split >= 0) {
      const head = part.subarray(0, split).toString("utf8");
      const disposition = /content-disposition:[^\r\n]*?[\s;]name="([^"]*)"(?:;\s*filename="([^"]*)")?/iu.exec(head);
      const type = /content-type:\s*([^\r\n]+)/iu.exec(head)?.[1]?.trim();
      if (disposition) parts.push({ name: disposition[1]!, ...(disposition[2] !== undefined ? { filename: disposition[2] } : {}), ...(type ? { contentType: type } : {}), data: part.subarray(split + 4) });
    }
    position = next;
  }
  return parts;
}

function numberField(value: unknown, name: string): number | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  const parsed = typeof value === "number" ? value : Number(String(value));
  if (!Number.isFinite(parsed)) throw new VideoJobError(400, "invalid_request", `${name} must be a number.`);
  return parsed;
}

/** `keyframes` is a JSON array of {frameIndex, strength, mode}, matched in order to the `keyframe` file parts. */
function keyframeInput(value: unknown, files: Array<{ bytes: Uint8Array; mime: string }>): NonNullable<CreateVideoInput["keyframes"]> {
  let list: unknown;
  try {
    list = typeof value === "string" ? JSON.parse(value) : value;
  } catch {
    throw new VideoJobError(400, "invalid_keyframes", "keyframes must be a JSON array.");
  }
  if (!Array.isArray(list) || list.length !== files.length || list.length === 0) {
    throw new VideoJobError(400, "invalid_keyframes", "Send one keyframe file part per entry of the keyframes array (multipart/form-data).");
  }
  return list.map((entry, position) => {
    const item = (entry ?? {}) as Record<string, unknown>;
    const frameIndex = Number(item.frameIndex);
    const strength = Number(item.strength);
    if (!Number.isInteger(frameIndex) || frameIndex < 0) throw new VideoJobError(400, "invalid_keyframes", `Keyframe ${position + 1}: frameIndex must be a whole number from 0.`);
    if (!Number.isFinite(strength) || strength < 0 || strength > 1) throw new VideoJobError(400, "invalid_keyframes", `Keyframe ${position + 1}: strength must be from 0 to 1.`);
    if (item.mode !== "replace" && item.mode !== "guide") throw new VideoJobError(400, "invalid_keyframes", `Keyframe ${position + 1}: mode must be replace or guide.`);
    return { ...files[position]!, frameIndex, strength, mode: item.mode };
  });
}

/** The create request from a JSON body or a form (OpenAI SDKs send multipart/form-data). */
export function createInput(body: Buffer, contentType: string): CreateVideoInput {
  let fields: Record<string, unknown> = {};
  let reference: CreateVideoInput["reference"];
  const keyframeFiles: Array<{ bytes: Uint8Array; mime: string }> = [];
  if (/^multipart\/form-data/iu.test(contentType)) {
    for (const part of parseMultipart(body, contentType)) {
      if (part.name === "input_reference" && part.filename !== undefined) {
        reference = { bytes: new Uint8Array(part.data), mime: part.contentType ?? "application/octet-stream" };
      } else if (part.name === "keyframe" && part.filename !== undefined) {
        keyframeFiles.push({ bytes: new Uint8Array(part.data), mime: part.contentType ?? "application/octet-stream" });
      } else fields[part.name] = part.data.toString("utf8");
    }
  } else {
    try {
      fields = JSON.parse(body.toString("utf8") || "{}") as Record<string, unknown>;
    } catch {
      throw new VideoJobError(400, "invalid_request", "The body is not valid JSON.");
    }
    if (typeof fields !== "object" || fields === null || Array.isArray(fields)) throw new VideoJobError(400, "invalid_request", "The body must be a JSON object.");
    if (fields.input_reference !== undefined) {
      throw new VideoJobError(400, "invalid_reference", "Send input_reference as a file in multipart/form-data; references by URL are not fetched.");
    }
  }
  const known = new Set(["prompt", "model", "seconds", "size", "seed", "fps", "overlap_frames", "blend_frames", "window_frames", "input_reference", "keyframes"]);
  const unknown = Object.keys(fields).filter((key) => !known.has(key));
  if (unknown.length > 0) throw new VideoJobError(400, "invalid_request", `Unknown field ${unknown[0]}.`);
  const input: CreateVideoInput = { prompt: typeof fields.prompt === "string" ? fields.prompt : "" };
  if (typeof fields.model === "string" && fields.model) input.model = fields.model;
  if (typeof fields.size === "string" && fields.size) input.size = fields.size;
  const optional = {
    seconds: numberField(fields.seconds, "seconds"),
    seed: numberField(fields.seed, "seed"),
    fps: numberField(fields.fps, "fps"),
    overlapFrames: numberField(fields.overlap_frames, "overlap_frames"),
    blendFrames: numberField(fields.blend_frames, "blend_frames"),
    windowFrames: numberField(fields.window_frames, "window_frames"),
  };
  for (const [key, value] of Object.entries(optional)) if (value !== undefined) (input as unknown as Record<string, unknown>)[key] = value;
  if (reference) input.reference = reference;
  if (keyframeFiles.length > 0 || fields.keyframes !== undefined) input.keyframes = keyframeInput(fields.keyframes, keyframeFiles);
  return input;
}

/** The OpenAI fields first, Orvlet's details under `orvlet` (without the owner's device id). */
function publicJob(job: VideoJob): unknown {
  const { owner: _owner, ...orvlet } = job.orvlet;
  return { ...job, orvlet };
}

const ROUTE = /^\/v1\/videos(?:\/(video_[0-9a-f]{32})(?:\/(content|cancel|retry))?)?$/u;

/** Handles a request when its path is a video route; returns false otherwise. */
export function handleVideoRoute(request: IncomingMessage, response: ServerResponse, url: URL, jobs: ServeVideoJobs, auth: VideoAuthorizer): boolean {
  if (!url.pathname.startsWith("/v1/videos")) return false;
  const match = ROUTE.exec(url.pathname);
  void (async () => {
    if (!match) return sendError(response, 404, "not_found", "No such route.");
    const [, id, action] = match;
    const method = request.method ?? "GET";
    if (!id && method === "POST") {
      const principal = await auth.authorize(request, "start");
      const input = createInput(await readBody(request), String(request.headers["content-type"] ?? ""));
      const job = await jobs.create(input, principal.deviceId);
      return sendJson(response, 200, publicJob(job));
    }
    if (!id && method === "GET") {
      await auth.authorize(request, "view");
      const data = (await jobs.list()).map(publicJob) as Array<{ id: string }>;
      return sendJson(response, 200, { object: "list", data, has_more: false, first_id: data[0]?.id ?? null, last_id: data.at(-1)?.id ?? null });
    }
    if (id && !action && method === "GET") {
      await auth.authorize(request, "view");
      const job = await jobs.get(id);
      return sendJson(response, 200, publicJob(job), job.status === "queued" || job.status === "in_progress" ? { "openai-poll-after-ms": "1000" } : {});
    }
    if (id && !action && method === "DELETE") {
      await auth.authorize(request, "start");
      return sendJson(response, 200, await jobs.delete(id));
    }
    if (id && action === "content" && method === "GET") {
      await auth.authorize(request, "view");
      const variant = url.searchParams.get("variant") ?? "video";
      if (variant !== "video") return sendError(response, 400, "invalid_variant", "Only variant=video is available.");
      const path = await jobs.contentPath(id);
      const info = await stat(path);
      response.writeHead(200, { ...HEADERS, "content-type": "video/mp4", "content-length": String(info.size), "content-disposition": `attachment; filename="${id}.mp4"` });
      createReadStream(path).pipe(response);
      return;
    }
    if (id && action === "cancel" && method === "POST") {
      await auth.authorize(request, "start");
      return sendJson(response, 200, publicJob(await jobs.cancel(id)));
    }
    if (id && action === "retry" && method === "POST") {
      await auth.authorize(request, "start");
      return sendJson(response, 200, publicJob(await jobs.retry(id)));
    }
    return sendError(response, 405, "method_not_allowed", `${method} is not allowed on ${url.pathname}.`);
  })().catch((error: unknown) => {
    if (response.headersSent) return response.end();
    if (error instanceof VideoJobError) return sendError(response, error.status, error.code, error.message);
    const status = typeof (error as { httpStatus?: unknown }).httpStatus === "number" ? (error as { httpStatus: number }).httpStatus : 500;
    const code = typeof (error as { code?: unknown }).code === "string" ? (error as { code: string }).code : "internal";
    sendError(response, status, code, error instanceof Error ? error.message : String(error));
  });
  return true;
}
