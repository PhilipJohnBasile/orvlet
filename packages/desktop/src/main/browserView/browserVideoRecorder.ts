import { chmod, link, lstat, mkdir, mkdtemp, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import type { BrowserRecordingArtifact, BrowserViewportSize } from "@orvlet/shared";
import { writeWebmDuration } from "./webmDuration.js";

export interface BrowserWebmRecorderFactoryInput {
  outputPath: string;
  targetFrame: unknown;
  viewport: BrowserViewportSize;
  fps: number;
  signal: AbortSignal;
}

export interface BrowserWebmRecorderSession {
  /** Stops the Chromium MediaRecorder, waiting for the last WebM chunk to be safely written. */
  stop(): Promise<void>;
  /** Stops recording and closes renderer/stream/file handles; must be reusable. */
  cancel(): Promise<void>;
}

export type BrowserWebmRecorderFactory = (
  input: BrowserWebmRecorderFactoryInput,
) => Promise<BrowserWebmRecorderSession>;

function abortError(message = "Browser recording cancelled"): DOMException {
  return new DOMException(message, "AbortError");
}

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) throw abortError();
}

/**
 * One-time setup of IAB WebM-specific media capabilities injected by the desktop main process; the pure orchestration layer
 * does not depend on Electron, making it easy to verify failure cleanup and artifact contracts and avoid Service/Host reverse references to runtime implementations.
 */
export async function recordBrowserVideo(input: {
  targetFrame: unknown;
  tempRoot: string;
  recordingId: string;
  viewport: BrowserViewportSize;
  fps: number;
  signal: AbortSignal;
  executeScenario(): Promise<void>;
  onPhase?(phase: "capturing" | "finalizing"): void;
  onCaptureComplete?(): void;
  createRecorder: BrowserWebmRecorderFactory;
  now?: () => number;
}): Promise<BrowserRecordingArtifact> {
  throwIfAborted(input.signal);
  if (typeof input.recordingId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(input.recordingId)) throw new Error("Invalid browser recording filename ID");
  await mkdir(input.tempRoot, { recursive: true });
  const operationDirectory = await mkdtemp(join(input.tempRoot, ".orvlet-recording-"));
  const outputPath = join(operationDirectory, "recording.webm");
  const destinationPath = join(input.tempRoot, `${input.recordingId}.webm`);
  const now = input.now ?? Date.now;
  let recorder: BrowserWebmRecorderSession | undefined;
  let completed = false;
  let published: { dev: number; ino: number } | undefined;

  try {
    throwIfAborted(input.signal);
    recorder = await input.createRecorder({
      outputPath,
      targetFrame: input.targetFrame,
      viewport: input.viewport,
      fps: input.fps,
      signal: input.signal,
    });
    throwIfAborted(input.signal);

    const captureStartedAt = now();
    input.onPhase?.("capturing");
    await input.executeScenario();
    throwIfAborted(input.signal);
    const durationMs = Math.max(0, Math.round(now() - captureStartedAt));

    // The page view is over: first release background surface watchdog, Waiting again recorder flush The end.
    input.onCaptureComplete?.();
    input.onPhase?.("finalizing");
    await recorder.stop();
    throwIfAborted(input.signal);

    const artifactStat = await stat(outputPath);
    if (!artifactStat.isFile() || artifactStat.size === 0) {
      throw new Error("Browser recording produced an empty WebM artifact");
    }
    // MediaRecorder leaves the length out of the file; add it so players can show it and seek.
    await writeWebmDuration(outputPath, durationMs).catch(() => false);
    await chmod(outputPath, 0o600);
    const finalStat = await lstat(outputPath);
    if (!finalStat.isFile()) throw new Error("Browser recording output changed before publication");
    await link(outputPath, destinationPath);
    published = { dev: finalStat.dev, ino: finalStat.ino };
    throwIfAborted(input.signal);
    completed = true;
    return {
      path: destinationPath,
      mimeType: "video/webm",
      width: input.viewport.width,
      height: input.viewport.height,
      fps: input.fps,
      durationMs,
      frameCount: Math.max(1, Math.round((durationMs / 1_000) * input.fps)),
    };
  } finally {
    if (!completed) {
      // An unpublished recording lives only in the exclusively owned operation directory.
      await recorder?.cancel().catch(() => undefined);
      if (published) {
        const current = await lstat(destinationPath).catch(() => undefined);
        if (current?.dev === published.dev && current.ino === published.ino) await rm(destinationPath, { force: true }).catch(() => undefined);
      }
    }
    await rm(operationDirectory, { recursive: true, force: true }).catch(() => undefined);
  }
}
