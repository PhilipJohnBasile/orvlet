// Types, refusals and small helpers of `orvlet serve` video jobs (specs/local-video-endpoint.md).
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile } from "node:fs/promises";
import { freemem, totalmem } from "node:os";
import { join } from "node:path";
import { writeJsonFileAtomic } from "../serve/file-io.js";

export type VideoStatus = "queued" | "in_progress" | "completed" | "failed";

export const VIDEO_ID = /^video_[0-9a-f]{32}$/u;

export class VideoJobError extends Error {
  constructor(
    /** HTTP status of the refusal. */
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export interface WindowRecord {
  index: number;
  frames: number;
  conditionFrames: number;
  startFrame: number;
  seed: number;
  status: "pending" | "running" | "done" | "failed";
  attempts: number;
  sha256?: string;
  seconds?: number;
  peakRssBytes?: number;
  peakMetalDriverBytes?: number;
  error?: string;
}

export interface MemoryAdmission {
  basis: "declared" | "measured" | "unknown";
  requiredBytes: number | null;
  availableBytes: number | null;
  checkedAt: number | null;
}

export interface VideoJob {
  id: string;
  object: "video";
  model: string;
  status: VideoStatus;
  progress: number;
  created_at: number;
  completed_at: number | null;
  expires_at: null;
  prompt: string;
  seconds: string;
  size: string;
  error: { code: string; message: string } | null;
  remixed_from_video_id: null;
  /** Orvlet's own fields; OpenAI clients ignore them. */
  orvlet: {
    owner: string;
    route: { id: string; label: string; model: string | null };
    fps: number;
    seed: number;
    totalFrames: number;
    plan: { windowFrames: number; overlapFrames: number; blendFrames: number; windows: number } | null;
    windows: WindowRecord[];
    referenceSha256: string | null;
    /** Pinned stills (row 2640): the frame, strength and mode each was asked for and the image's digest. */
    keyframes?: Array<{ frameIndex: number; strength: number; mode: "replace" | "guide"; sha256: string; file: string }>;
    memory: MemoryAdmission;
    startedAt: number | null;
    estimatedSecondsRemaining: number | null;
    attempt: number;
    output: { sha256: string; bytes: number; frames: number; blendedFrames: number } | null;
  };
}

export interface CreateVideoInput {
  prompt: string;
  model?: string;
  seconds?: number;
  size?: string;
  seed?: number;
  fps?: number;
  overlapFrames?: number;
  blendFrames?: number;
  windowFrames?: number;
  /** A PNG or JPEG first frame (OpenAI `input_reference`). */
  reference?: { bytes: Uint8Array; mime: string };
  /** Pinned stills (row 2640), for a route that declares traits.keyframes. */
  keyframes?: Array<{ bytes: Uint8Array; mime: string; frameIndex: number; strength: number; mode: "replace" | "guide" }>;
}

export interface MemoryProbe {
  (): Promise<{ availableBytes: number; totalBytes: number }>;
}

/** Free + inactive + speculative + purgeable pages (`vm_stat`): the memory a new process can use now. */
export const systemMemory: MemoryProbe = () =>
  new Promise((resolve) => {
    if (process.platform !== "darwin") return resolve({ availableBytes: freemem(), totalBytes: totalmem() });
    execFile("/usr/bin/vm_stat", (error, stdout) => {
      if (error) return resolve({ availableBytes: freemem(), totalBytes: totalmem() });
      const pageSize = Number(/page size of (\d+) bytes/u.exec(stdout)?.[1] ?? 16_384);
      const pages = (name: string) => Number(new RegExp(`${name}:\\s+(\\d+)`, "u").exec(stdout)?.[1] ?? 0);
      const available = (pages("Pages free") + pages("Pages inactive") + pages("Pages speculative") + pages("Pages purgeable")) * pageSize;
      resolve({ availableBytes: available, totalBytes: totalmem() });
    });
  });

export function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export async function sha256File(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

export function gib(bytes: number): string {
  return (bytes / 1024 ** 3).toFixed(1);
}

/** Peak memory the tool reported per route (`<videos>/route-memory.json`). */
export async function readMeasuredMemory(root: string): Promise<Record<string, number>> {
  const text = await readFile(join(root, "route-memory.json"), "utf8").catch(() => "{}");
  try {
    return JSON.parse(text) as Record<string, number>;
  } catch {
    return {};
  }
}

/** Keeps the largest reported peak per route: the tool's peak resident memory plus its peak Metal allocation (an estimate). */
export async function recordMeasuredMemory(root: string, routeId: string, rss: number | undefined, driver: number | undefined): Promise<void> {
  if (rss === undefined && driver === undefined) return;
  const current = await readMeasuredMemory(root);
  current[routeId] = Math.max(current[routeId] ?? 0, (rss ?? 0) + (driver ?? 0));
  await writeJsonFileAtomic(join(root, "route-memory.json"), current);
}
