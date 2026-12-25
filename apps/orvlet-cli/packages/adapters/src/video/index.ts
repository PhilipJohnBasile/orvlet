import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { z } from "zod";
import type { ExecutionPort, TraceContext, VideoProcessorPort } from "@orvlet/contracts";

const inspectionSchema = z.object({
  revision: z.string().min(1).max(256),
  durationSeconds: z.number().positive().max(43_200),
  hasAudio: z.boolean(),
});
const sectionSchema = z.object({
  startSeconds: z.number().nonnegative(),
  endSeconds: z.number().positive(),
  transcript: z.object({
    startSeconds: z.number().nonnegative(), endSeconds: z.number().positive(),
    text: z.string().max(24_000), error: z.string().max(1000).optional(),
  }).optional(),
});
const MAX_CLIP_BYTES = 24 * 1024 * 1024;

export function createNativeVideoProcessor(options: {
  executionPort: ExecutionPort; executablePath: string; tempRoot?: string;
}): VideoProcessorPort {
  if (!isAbsolute(options.executablePath)) throw new Error("The video decoder needs an absolute bundled executable path.");
  async function run(args: string[], trace: TraceContext, signal?: AbortSignal): Promise<unknown> {
    signal?.throwIfAborted();
    const result = await options.executionPort.run({
      command: { mode: "argv", file: options.executablePath, args: ["video-read", ...args] },
      timeoutMs: 180_000, trace,
    }, { signal });
    signal?.throwIfAborted();
    if (result.cancelled) throw new Error("Video analysis was cancelled.");
    if (result.status !== "completed" || result.exitCode !== 0) {
      throw new Error(result.timedOut ? "Video decoding timed out." :
        `Video decoding failed: ${result.stderr.text.trim().slice(-700) || "the decoder could not read this section"}`);
    }
    if (result.stdout.text.length > 32_000) throw new Error("The video decoder returned an oversized response.");
    return JSON.parse(result.stdout.text);
  }
  return {
    async inspect(request, call) {
      if (!isAbsolute(request.filePath)) throw new Error("Video analysis requires a local absolute file path.");
      return inspectionSchema.parse(await run(["inspect", request.filePath], request.trace, call?.signal));
    },
    async readSection(request, call) {
      if (!isAbsolute(request.filePath) || !Number.isFinite(request.startSeconds) || request.startSeconds < 0 ||
        !Number.isFinite(request.durationSeconds) || request.durationSeconds <= 0 || request.durationSeconds > 10 ||
        !Number.isFinite(request.audioSeconds) || request.audioSeconds < 0 || request.audioSeconds > 60) {
        throw new Error("Video section bounds are invalid.");
      }
      const directory = await mkdtemp(join(options.tempRoot ?? tmpdir(), "orvlet-video-"));
      try {
        const section = sectionSchema.parse(await run([
          "section", request.filePath, request.revision, String(request.startSeconds),
          String(request.durationSeconds), String(request.audioSeconds), directory,
        ], request.trace, call?.signal));
        const expectedEnd = request.startSeconds + request.durationSeconds;
        if (Math.abs(section.startSeconds - request.startSeconds) > 0.01 || Math.abs(section.endSeconds - expectedEnd) > 0.05 ||
          (section.transcript && (Math.abs(section.transcript.startSeconds - request.startSeconds) > 0.01 ||
            Math.abs(section.transcript.endSeconds - request.startSeconds - request.audioSeconds) > 0.05 ||
            section.transcript.endSeconds <= section.transcript.startSeconds))) {
          throw new Error("The video decoder returned mismatched section times.");
        }
        const path = join(directory, "clip.mp4");
        const info = await stat(path);
        if (!info.isFile() || info.size === 0 || info.size > MAX_CLIP_BYTES) throw new Error("The decoded video section exceeds the model's input limit.");
        const video = await readFile(path);
        call?.signal?.throwIfAborted();
        if (video.byteLength > MAX_CLIP_BYTES) throw new Error("The decoded video section grew beyond its limit.");
        return { ...section, video };
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    },
  };
}
