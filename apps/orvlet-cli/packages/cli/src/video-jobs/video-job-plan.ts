// Validation and planning of one `POST /v1/videos` request (specs/local-video-endpoint.md, "Routes";
// specs/video-long-windows.md, "Plan"), and the route file it is checked against.
import { readFile } from "node:fs/promises";
import { commandRoutesFileSchema, type CommandRouteConfig } from "@orvlet/shared/movie-command-routes";
import { MAX_KEYFRAMES, validateKeyframes } from "@orvlet/shared/video-keyframes";
import { planVideoWindows, WindowPlanError, type WindowPlan } from "@orvlet/shared/video-window-plan";
import { sha256, VideoJobError, type CreateVideoInput, type VideoJob } from "./video-job-types.js";

const SIZE = /^(\d{2,4})x(\d{2,4})$/u;
const MAX_PROMPT = 4_000;
const MAX_SECONDS = 120;
const DEFAULT_SIZE = "512x320";
const DEFAULT_SECONDS = 4;
const DEFAULT_FPS = 24;

export interface PlannedRequest {
  route: CommandRouteConfig;
  prompt: string;
  fps: number;
  seed: number;
  width: number;
  height: number;
  plan: WindowPlan;
  windowed: boolean;
  reference: { bytes: Uint8Array; extension: ".png" | ".jpg"; sha256: string } | null;
  keyframes: Array<{ bytes: Uint8Array; extension: ".png" | ".jpg"; sha256: string; frameIndex: number; strength: number; mode: "replace" | "guide" }>;
}

function pngOrJpeg(bytes: Uint8Array): ".png" | ".jpg" | null {
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return ".png";
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return ".jpg";
  return null;
}

function chooseRoute(routes: CommandRouteConfig[], model: string | undefined, routesFile: string, problem: string | undefined): CommandRouteConfig {
  if (routes.length === 0) {
    throw new VideoJobError(
      400,
      "no_local_video_model",
      `No local video model is installed. Declare one as a local command route with traits.videoModel in ${routesFile} (specs/movie-projects.md, "Command routes"); nothing is sent to a hosted service.${problem ? ` ${problem}` : ""}`,
    );
  }
  const route = model ? routes.find((candidate) => candidate.id === model) : routes.length === 1 ? routes[0] : undefined;
  if (!route) {
    throw new VideoJobError(
      400,
      "model_not_found",
      `${model ? `No local video model "${model}".` : "Several local video models are installed; name one as model."} Installed: ${routes.map((candidate) => candidate.id).join(", ")}.`,
    );
  }
  return route;
}

function windowPlan(route: CommandRouteConfig, input: CreateVideoInput, totalFrames: number, seconds: number): WindowPlan {
  if (!route.window) {
    if (seconds > route.maxClipSeconds) {
      throw new VideoJobError(400, "too_long", `${route.label} makes at most ${route.maxClipSeconds} s per clip and does not declare a window for longer clips (specs/video-long-windows.md).`);
    }
    if (input.overlapFrames !== undefined || input.blendFrames !== undefined || input.windowFrames !== undefined) {
      throw new VideoJobError(400, "invalid_window", `${route.id} does not declare a window, so overlap_frames, blend_frames and window_frames do not apply.`);
    }
    return planVideoWindows({ totalFrames, windowFrames: totalFrames, overlapFrames: 1, blendFrames: 0 });
  }
  const { step, frames, maxOverlapFrames } = route.window;
  const windowFrames = input.windowFrames ?? frames;
  if (windowFrames > frames) throw new VideoJobError(400, "invalid_window", `window_frames is at most ${frames} for ${route.id}.`);
  const overlapFrames = input.overlapFrames ?? Math.min(maxOverlapFrames, step > 1 ? step + 1 : Math.max(1, Math.floor(windowFrames / 6)));
  if (overlapFrames > maxOverlapFrames) throw new VideoJobError(400, "invalid_window", `overlap_frames is at most ${maxOverlapFrames} for ${route.id}.`);
  const blendFrames = input.blendFrames ?? overlapFrames;
  try {
    return planVideoWindows({ totalFrames, windowFrames, overlapFrames, blendFrames, ...(step > 1 ? { frameStep: step } : {}) });
  } catch (error) {
    if (error instanceof WindowPlanError) throw new VideoJobError(400, error.code === "too-many-windows" ? "too_long" : "invalid_window", error.message);
    throw error;
  }
}

/** Checks a create request against the declared routes and plans its windows; refuses with a 4xx. */
export function planRequest(input: CreateVideoInput, routes: CommandRouteConfig[], routesFile: string, problem?: string): PlannedRequest {
  const prompt = input.prompt?.trim() ?? "";
  if (!prompt || [...prompt].length > MAX_PROMPT) throw new VideoJobError(400, "invalid_prompt", `prompt is required (at most ${MAX_PROMPT} characters).`);
  const route = chooseRoute(routes, input.model, routesFile, problem);
  const fps = input.fps ?? DEFAULT_FPS;
  if (!Number.isInteger(fps) || fps < 8 || fps > 60) throw new VideoJobError(400, "invalid_fps", "fps must be a whole number from 8 to 60.");
  const seconds = input.seconds ?? DEFAULT_SECONDS;
  if (!Number.isFinite(seconds) || seconds <= 0 || seconds > MAX_SECONDS) throw new VideoJobError(400, "invalid_seconds", `seconds must be more than 0 and at most ${MAX_SECONDS}.`);
  const size = SIZE.exec(input.size ?? DEFAULT_SIZE);
  const width = Number(size?.[1]);
  const height = Number(size?.[2]);
  if (!size || width < 64 || height < 64 || width > 1920 || height > 1920 || width % 2 || height % 2) {
    throw new VideoJobError(400, "invalid_size", "size must be WIDTHxHEIGHT with even sides from 64 to 1920.");
  }
  const seed = input.seed ?? 0;
  if (!Number.isInteger(seed) || seed < 0 || seed > 2_147_483_000) throw new VideoJobError(400, "invalid_seed", "seed must be a whole number from 0 to 2147483000.");
  let totalFrames = Math.max(2, Math.round(seconds * fps));
  const keyframeInput = input.keyframes ?? [];
  if (keyframeInput.length > 0) {
    if (!route.traits.keyframes || route.window) {
      throw new VideoJobError(400, "keyframes_not_supported", `${route.id} does not take keyframes${route.window ? " in windowed mode" : ""}.`);
    }
    // The model works on 8k+1 frames; the clip is rounded up so every pinned index exists.
    totalFrames = 8 * Math.ceil((totalFrames - 1) / 8) + 1;
  }
  const plan = windowPlan(route, input, totalFrames, seconds);
  let reference: PlannedRequest["reference"] = null;
  if (input.reference) {
    if (!route.traits.referenceImages) throw new VideoJobError(400, "reference_not_supported", `${route.id} does not take a reference image.`);
    const extension = pngOrJpeg(input.reference.bytes);
    if (!extension) throw new VideoJobError(400, "invalid_reference", "input_reference must be a PNG or JPEG image.");
    reference = { bytes: input.reference.bytes, extension, sha256: sha256(input.reference.bytes) };
  }
  const keyframes: PlannedRequest["keyframes"] = [];
  if (keyframeInput.length > MAX_KEYFRAMES) throw new VideoJobError(400, "invalid_keyframes", `At most ${MAX_KEYFRAMES} keyframes are allowed.`);
  for (const [position, frame] of keyframeInput.entries()) {
    const extension = pngOrJpeg(frame.bytes);
    if (!extension) throw new VideoJobError(400, "invalid_keyframes", `Keyframe ${position + 1} must be a PNG or JPEG image.`);
    keyframes.push({ bytes: frame.bytes, extension, sha256: sha256(frame.bytes), frameIndex: frame.frameIndex, strength: frame.strength, mode: frame.mode });
  }
  if (keyframes.length > 0) {
    const checked = validateKeyframes(keyframes.map((frame) => ({ path: "/keyframe", frameIndex: frame.frameIndex, strength: frame.strength, mode: frame.mode })), totalFrames);
    if (!checked.ok) throw new VideoJobError(400, "invalid_keyframes", checked.errors[0]!);
  }
  return { route, prompt, fps, seed, width, height, plan, windowed: Boolean(route.window), reference, keyframes };
}

/** The plan a job was made with, for composing and retries. */
export function planFromJob(job: VideoJob): WindowPlan {
  const plan = job.orvlet.plan;
  if (!plan) return planVideoWindows({ totalFrames: job.orvlet.totalFrames, windowFrames: job.orvlet.totalFrames, overlapFrames: 1, blendFrames: 0 });
  return planVideoWindows({ totalFrames: job.orvlet.totalFrames, windowFrames: plan.windowFrames, overlapFrames: plan.overlapFrames, blendFrames: plan.blendFrames });
}

/** The user's declared local video-model routes; only `kind: "local"` routes with `traits.videoModel`. */
export async function readVideoRoutes(file: string): Promise<{ routes: CommandRouteConfig[]; problem?: string }> {
  const text = await readFile(file, "utf8").catch(() => null);
  if (text === null) return { routes: [] };
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { routes: [], problem: "The movie route file is not valid JSON." };
  }
  const parsed = commandRoutesFileSchema.safeParse(value);
  if (!parsed.success) return { routes: [], problem: `The movie route file is invalid: ${parsed.error.issues[0]?.message ?? "unknown"}.` };
  return { routes: parsed.data.routes.filter((route) => route.kind === "local" && route.traits.videoModel) };
}
