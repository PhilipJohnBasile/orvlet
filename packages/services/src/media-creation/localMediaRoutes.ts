// Further local media routes of the desktop Local Host (specs/media-creation-jobs.md, "Desktop
// routes"): Apple speech through the Orvlet Engine, and video tools the user declared as movie
// command routes (specs/movie-projects.md, "Command routes"). Nothing here downloads or installs.
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { composeWindows } from "@orvlet/shared/video-window-compose";
import { MAX_VIDEO_WINDOWS, planVideoWindows, WindowPlanError, type WindowPlan } from "@orvlet/shared/video-window-plan";
import type { OrvletEngineMediaService } from "../model-provider/orvletEngineMedia.js";
import { locateMovieTools, MovieCancelledError, type MovieTools } from "../movie-projects/movieMedia.js";
import type { MovieRoute } from "../movie-projects/movieRoutes.js";
import {
  MediaRouteInterruptedError,
  isLocalConnectionLoss,
  type LocalMediaRoute,
  type MediaCreationRequest,
  type MediaJobProgress,
  type MediaRouteOutput,
  type MediaWindowProgress,
} from "./mediaCreationTypes.js";

export const ENGINE_SPEECH_ROUTE_ID = "local:orvlet-engine-speech";
const SPEECH_MAX_SECONDS = 120;
const COMMAND_ROUTE_PREFIX = "local:command:";

export function commandMediaRouteId(movieRouteId: string): string {
  return `${COMMAND_ROUTE_PREFIX}${movieRouteId}`;
}

export function createEngineSpeechRoute(options: {
  media: Pick<OrvletEngineMediaService, "synthesize">;
  voice: string;
}): LocalMediaRoute {
  return {
    capabilities: {
      routeId: ENGINE_SPEECH_ROUTE_ID,
      kind: "local",
      provider: "Orvlet Engine speech (this Mac)",
      model: options.voice ? `apple-speech:${options.voice}` : "apple-speech",
      modalities: { audio: { maxCount: 1, maxDurationSeconds: SPEECH_MAX_SECONDS, acceptsInputAssets: false } },
    },
    async run({ request, signal }) {
      const speed = request.settings?.speed;
      const wav = await options.media.synthesize({
        text: request.prompt,
        voice: typeof request.settings?.voice === "string" && request.settings.voice ? request.settings.voice : options.voice,
        ...(typeof speed === "number" ? { speed } : {}),
        signal,
      }).catch((error: unknown) => {
        if (isLocalConnectionLoss(error)) throw new MediaRouteInterruptedError("The Orvlet Engine stopped during the run (the app was quitting or the engine ended).");
        throw error;
      });
      return [{ bytes: wav, mime: "audio/wav", fileName: "speech.wav" }];
    },
  };
}

const intSetting = (value: unknown, fallback: number, low: number, high: number): number =>
  typeof value === "number" && Number.isInteger(value) && value >= low && value <= high ? value : fallback;

/** The longest clip a windowed route is offered for: the window limit at 24 fps, at most 120 s. */
function windowedMaxSeconds(window: NonNullable<MovieRoute["window"]>, fallback: number): number {
  const overlap = Math.min(window.maxOverlapFrames, window.step > 1 ? window.step + 1 : Math.max(1, Math.floor(window.frames / 6)));
  const frames = window.frames + (MAX_VIDEO_WINDOWS - 1) * (window.frames - overlap);
  return Math.max(fallback, Math.min(120, Math.floor(frames / 24)));
}

export interface CommandVideoRouteOptions {
  /** Where a windowed job keeps its finished windows between attempts (`<media-jobs>/windows`). */
  workRoot?: () => string;
  /** FFmpeg and ffprobe for composing windows; default: found on this Mac. */
  tools?: () => Promise<MovieTools>;
}

interface WindowManifest {
  /** The plan the windows were made for; a different plan makes every window again. */
  key: string;
  windows: Record<string, { sha256: string; seconds: number; attempts: number }>;
  /** Runs started per window, including failed ones. */
  attempts?: Record<string, number>;
}

async function fileSha256(path: string): Promise<string | null> {
  try {
    return createHash("sha256").update(await readFile(path)).digest("hex");
  } catch {
    return null;
  }
}

/** A local video model tool the user declared (`traits.videoModel`), as a media job route. */
export function createCommandVideoMediaRoute(route: MovieRoute, options: CommandVideoRouteOptions = {}): LocalMediaRoute {
  const info = route.info;
  const window = route.window;
  const workRoot = options.workRoot;
  const windowed = Boolean(window && workRoot);
  return {
    capabilities: {
      routeId: commandMediaRouteId(info.id),
      kind: "local",
      provider: info.label,
      model: info.model ?? info.id,
      modalities: {
        video: {
          maxCount: 1,
          maxDurationSeconds: windowed && window ? windowedMaxSeconds(window, info.maxClipSeconds) : info.maxClipSeconds,
          acceptsInputAssets: info.traits?.referenceImages === true,
        },
      },
    },
    ...(windowed
      ? {
          retryable: true,
          async discardKeptWork(jobId: string) {
            if (/^[0-9a-f-]{36}$/u.test(jobId)) await rm(join(workRoot!(), jobId), { recursive: true, force: true });
          },
        }
      : {}),
    async run({ request, signal, jobId, retry, onProgress }) {
      const settings = request.settings ?? {};
      const shot = {
        prompt: request.prompt,
        durationSeconds: request.durationSeconds ?? 2,
        width: intSetting(settings.width, 512, 64, 1920),
        height: intSetting(settings.height, 320, 64, 1920),
        fps: intSetting(settings.fps, 24, 1, 60),
        seed: intSetting(settings.seed, 0, 0, 4_294_967_295),
      };
      if (windowed && window && jobId && /^[0-9a-f-]{36}$/u.test(jobId)) {
        return runWindowed({ route, window, shot, settings, request, signal, dir: join(workRoot!(), jobId), retry: retry === true, onProgress, tools: options.tools ?? locateMovieTools });
      }
      const work = await mkdtemp(join(tmpdir(), "orvlet-media-video-"));
      try {
        const references = await writeReferences(work, request);
        const outPath = join(work, "clip.mp4");
        await route.generate({ ...shot, referenceImages: references, outPath, signal });
        const bytes = new Uint8Array(await readFile(outPath));
        return [{ bytes, mime: "video/mp4", fileName: `${info.id}.mp4` }];
      } finally {
        await rm(work, { recursive: true, force: true });
      }
    },
  };
}

async function writeReferences(dir: string, request: MediaCreationRequest): Promise<string[]> {
  const references: string[] = [];
  for (const [index, asset] of (request.inputAssets ?? []).entries()) {
    const extension = extname(asset.name).toLowerCase() === ".jpg" || extname(asset.name).toLowerCase() === ".jpeg" ? ".jpg" : ".png";
    const path = join(dir, `reference-${index + 1}${extension}`);
    await writeFile(path, asset.bytes, { mode: 0o600 });
    references.push(path);
  }
  return references;
}

/**
 * A long clip as overlapping windows (specs/video-long-windows.md, "Desktop"): one model run per
 * window, each conditioned on the previous window's last frames, then the seams crossfaded. Finished
 * windows are kept in the job's folder with their SHA-256, so a retry makes only the missing ones.
 */
async function runWindowed(input: {
  route: MovieRoute;
  window: NonNullable<MovieRoute["window"]>;
  shot: { prompt: string; durationSeconds: number; width: number; height: number; fps: number; seed: number };
  settings: Readonly<Record<string, string | number | boolean>>;
  request: MediaCreationRequest;
  signal: AbortSignal;
  dir: string;
  retry: boolean;
  onProgress: ((progress: MediaJobProgress) => void) | undefined;
  tools: () => Promise<MovieTools>;
}): Promise<MediaRouteOutput[]> {
  const { route, window, shot, settings, signal, dir } = input;
  // A window setting outside its range is refused, never silently replaced by the default.
  const windowSetting = (name: "windowFrames" | "overlapFrames" | "blendFrames", fallback: number, low: number, high: number): number => {
    const value = settings[name];
    if (value === undefined) return fallback;
    if (typeof value !== "number" || !Number.isInteger(value) || value < low || value > high) {
      throw new Error(`The clip cannot be planned as windows: ${name} must be a whole number from ${low} to ${high} for ${route.info.label}.`);
    }
    return value;
  };
  const windowFrames = windowSetting("windowFrames", window.frames, 2, window.frames);
  const defaultOverlap = Math.min(window.maxOverlapFrames, window.step > 1 ? window.step + 1 : Math.max(1, Math.floor(windowFrames / 6)));
  const overlapFrames = windowSetting("overlapFrames", defaultOverlap, 1, window.maxOverlapFrames);
  const blendFrames = windowSetting("blendFrames", overlapFrames, 0, overlapFrames);
  const totalFrames = Math.max(2, Math.round(shot.durationSeconds * shot.fps));
  let plan: WindowPlan;
  try {
    plan = planVideoWindows({ totalFrames, windowFrames, overlapFrames, blendFrames, ...(window.step > 1 ? { frameStep: window.step } : {}) });
  } catch (error) {
    if (error instanceof WindowPlanError) throw new Error(`The clip cannot be planned as windows: ${error.message}`);
    throw error;
  }
  const tools = await input.tools();
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const key = JSON.stringify({ ...shot, prompt: createHash("sha256").update(shot.prompt).digest("hex"), totalFrames, windowFrames, overlapFrames, blendFrames });
  const manifestPath = join(dir, "windows.json");
  let manifest: WindowManifest = { key, windows: {} };
  if (input.retry) {
    try {
      const stored = JSON.parse(await readFile(manifestPath, "utf8")) as WindowManifest;
      if (stored.key === key && stored.windows && typeof stored.windows === "object") manifest = stored;
    } catch {
      // Nothing kept: every window is made again.
    }
  }
  const saveManifest = async () => {
    await writeFile(`${manifestPath}.part`, JSON.stringify(manifest, null, 2), { mode: 0o600 });
    await rename(`${manifestPath}.part`, manifestPath);
  };
  // References: the request's (first submit), or the ones kept from the first attempt (a retry).
  let references = (await readdir(dir)).filter((name) => /^reference-\d+\.(png|jpg)$/u.test(name)).sort().map((name) => join(dir, name));
  if (!input.retry || references.length === 0) references = await writeReferences(dir, input.request);
  const items: MediaWindowProgress[] = plan.windows.map((planned) => ({
    index: planned.index, status: "pending", frames: planned.frames, startFrame: planned.startFrame,
    conditionFrames: planned.conditionFrames, seed: shot.seed + planned.index, attempts: manifest.attempts?.[planned.index] ?? manifest.windows[planned.index]?.attempts ?? 0,
  }));
  const madeSeconds: number[] = [];
  let current = { index: -1, fraction: 0 };
  const report = (step?: string) => {
    const done = items.filter((item) => item.status === "done").length;
    const share = (done + (current.index >= 0 ? current.fraction : 0)) / items.length;
    const average = madeSeconds.length ? madeSeconds.reduce((sum, value) => sum + value, 0) / madeSeconds.length : null;
    const left = items.length - done - (current.index >= 0 ? current.fraction : 0);
    input.onProgress?.({
      percent: Math.min(99, Math.round(share * 95)),
      estimatedSecondsRemaining: average === null ? null : Math.round(average * left),
      ...(step ? { step } : {}),
      windows: { totalFrames, fps: shot.fps, windowFrames, overlapFrames, blendFrames, items: items.map((item) => ({ ...item })) },
    });
  };
  const files = plan.windows.map((planned) => join(dir, `w${planned.index}.mp4`));
  for (const planned of plan.windows) {
    if (signal.aborted) throw new MovieCancelledError();
    const recorded = manifest.windows[planned.index];
    if (recorded && (await fileSha256(files[planned.index]!)) === recorded.sha256) {
      items[planned.index] = { ...items[planned.index]!, status: "done", sha256: recorded.sha256, seconds: recorded.seconds, kept: true };
      continue;
    }
    delete manifest.windows[planned.index];
    const attempts = items[planned.index]!.attempts + 1;
    manifest.attempts = { ...manifest.attempts, [planned.index]: attempts };
    items[planned.index] = { ...items[planned.index]!, status: "running", attempts };
    current = { index: planned.index, fraction: 0 };
    report(`Window ${planned.index + 1} of ${plan.windows.length}`);
    const partial = join(dir, `w${planned.index}.partial.mp4`);
    await rm(partial, { force: true });
    const started = Date.now();
    try {
      await route.generate({
        ...shot,
        seed: shot.seed + planned.index,
        durationSeconds: planned.frames / shot.fps,
        // Only the first window starts from the reference image.
        referenceImages: planned.index === 0 ? references : [],
        outPath: partial,
        frames: planned.frames,
        ...(planned.index > 0 ? { conditionVideo: files[planned.index - 1]!, conditionFrames: planned.conditionFrames } : {}),
        signal,
        onProgress: (step, steps) => {
          if (steps > 0) {
            current = { index: planned.index, fraction: Math.min(1, step / steps) };
            report(`Window ${planned.index + 1} of ${plan.windows.length}: step ${step} of ${steps}`);
          }
        },
      });
    } catch (error) {
      await rm(partial, { force: true });
      items[planned.index] = { ...items[planned.index]!, status: "failed", error: (error instanceof Error ? error.message : String(error)).slice(0, 600) };
      delete manifest.windows[planned.index];
      await saveManifest();
      current = { index: -1, fraction: 0 };
      report(`Window ${planned.index + 1} of ${plan.windows.length} failed`);
      throw error;
    }
    await rename(partial, files[planned.index]!);
    const seconds = Math.round((Date.now() - started) / 100) / 10;
    madeSeconds.push(seconds);
    const sha256 = (await fileSha256(files[planned.index]!))!;
    manifest.windows[planned.index] = { sha256, seconds, attempts };
    await saveManifest();
    items[planned.index] = { ...items[planned.index]!, status: "done", sha256, seconds };
    current = { index: -1, fraction: 0 };
    report();
  }
  report("Crossfading the seams");
  const out = join(dir, "video.mp4");
  const composed = await composeWindows({ ffmpeg: tools.ffmpeg, ffprobe: tools.ffprobe, plan, windowFiles: files, fps: shot.fps, outPath: out, signal });
  const bytes = new Uint8Array(await readFile(out));
  await rm(out, { force: true });
  input.onProgress?.({
    percent: 100,
    estimatedSecondsRemaining: 0,
    step: `${plan.windows.length} window${plan.windows.length === 1 ? "" : "s"} composed`,
    windows: { totalFrames, fps: shot.fps, windowFrames, overlapFrames, blendFrames, items },
  });
  return [{
    bytes,
    mime: "video/mp4",
    fileName: `${route.info.id}.mp4`,
    report: {
      windowPlan: { totalFrames, fps: shot.fps, windowFrames, overlapFrames, blendFrames, windows: plan.windows.length },
      windows: items.map((item) => ({ index: item.index, frames: item.frames, startFrame: item.startFrame, seed: item.seed, attempts: item.attempts, sha256: item.sha256, seconds: item.seconds, kept: item.kept === true })),
      composedFrames: composed.frames,
      blendedFrames: composed.blendedFrames,
    },
  }];
}
