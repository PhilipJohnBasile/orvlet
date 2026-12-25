// Generative render of `orvlet video` through a local video-model command route (specs/video-creation.md,
// "Generative providers"): one clip per shot from the shot's prompt and first consented reference,
// conformed to the project's exact frame counts, with the project's sound cues mixed by FFmpeg.
// Clips are cached by everything that made them, so an edit regenerates only the shots it changed.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { buildCommandArgs, type CommandRouteConfig } from "@orvlet/shared/movie-command-routes";
import { computeVideoTimeline, type VideoProject } from "@orvlet/shared/video-project";
import type { VideoProviderDescriptor } from "@orvlet/shared/video-providers";
import { cueAudioFilters, encodeArguments, sha256File, VideoRenderError, type VideoTools } from "./video-render.js";

const BASE_ENV = ["PATH", "HOME", "TMPDIR", "LANG", "LC_ALL", "USER"] as const;
const STDERR_TAIL = 4_000;

export interface GenerativeRenderOptions {
  project: VideoProject;
  directory: string;
  provider: VideoProviderDescriptor;
  route: CommandRouteConfig;
  referencePaths: ReadonlyMap<string, string>;
  referenceHashes: ReadonlyMap<string, string>;
  tools: VideoTools;
  outputPath: string;
  env: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  beforeCommit?: () => Promise<void>;
  /** Progress lines (one per shot) for a caller that shows them. */
  onProgress?: (message: string) => void;
}

/** A shot's seed: stable for the project and shot, so a regenerated clip is reproducible. */
export function shotSeed(projectId: string, shotId: string): number {
  return Number.parseInt(createHash("sha256").update(`${projectId}\0${shotId}`).digest("hex").slice(0, 8), 16) % 2_147_483_647;
}

function run(file: string, args: string[], options: { env?: NodeJS.ProcessEnv; signal?: AbortSignal; timeoutMs: number; group: boolean; label: string }): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { stdio: ["ignore", "ignore", "pipe"], ...(options.env ? { env: options.env } : {}), detached: options.group });
    let stderr = "";
    let reason: "cancel" | "timeout" | undefined;
    child.stderr.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString("utf8")).slice(-STDERR_TAIL);
    });
    const stop = (why: "cancel" | "timeout") => {
      if (reason) return;
      reason = why;
      const kill = (signal: NodeJS.Signals) => {
        try {
          if (options.group && child.pid) process.kill(-child.pid, signal);
          else child.kill(signal);
        } catch {
          // already gone
        }
      };
      kill("SIGTERM");
      setTimeout(() => kill("SIGKILL"), 5_000).unref();
    };
    const timer = setTimeout(() => stop("timeout"), options.timeoutMs);
    const onAbort = () => stop("cancel");
    if (options.signal?.aborted) onAbort();
    options.signal?.addEventListener("abort", onAbort, { once: true });
    child.on("error", (error) => reject(new VideoRenderError("render-failed", `${options.label} could not start: ${error.message}`)));
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      if (options.group && reason && child.pid) {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {
          // the group is gone
        }
      }
      if (reason === "cancel") reject(new VideoRenderError("cancelled", "Rendering was cancelled; no output was kept."));
      else if (reason === "timeout") reject(new VideoRenderError("render-failed", `${options.label} did not finish in time and was stopped.`));
      else if (code === 0) resolve();
      else reject(new VideoRenderError("render-failed", `${options.label} failed (${signal ?? `exit ${code}`}): ${stderr.trim().split("\n").slice(-3).join(" ")}`));
    });
  });
}

export async function renderGenerativeVideo(options: GenerativeRenderOptions): Promise<{
  sha256: string;
  frames: number;
  seconds: number;
  clips: { shotId: string; file: string; sha256: string; cached: boolean }[];
}> {
  const { project, route } = options;
  const timeline = computeVideoTimeline(project);
  const clipsDir = join(options.directory, "renders", "clips");
  await mkdir(clipsDir, { recursive: true });
  const env: NodeJS.ProcessEnv = {};
  for (const name of BASE_ENV) if (options.env[name] !== undefined) env[name] = options.env[name];
  for (const name of route.passEnv) if (options.env[name] !== undefined) env[name] = options.env[name];
  Object.assign(env, route.env);
  const clips: { shotId: string; file: string; sha256: string; cached: boolean }[] = [];
  // Every shot needs a prompt; checked before any clip is made.
  const unprompted = project.shots.filter((shot) => !shot.prompt.trim()).map((shot) => shot.id);
  if (unprompted.length > 0) {
    throw new VideoRenderError("shot-prompt-missing", `Shot ${unprompted.join(", ")} has no prompt; a generative provider makes each shot from its prompt. Nothing was generated.`);
  }
  for (const [index, shot] of project.shots.entries()) {
    const seconds = shot.durationFrames / project.fps;
    const referenceId = options.provider.capabilities.references ? shot.referenceIds[0] : undefined;
    const reference = referenceId ? options.referencePaths.get(referenceId) : undefined;
    const seed = shotSeed(project.id, shot.id);
    const key = createHash("sha256")
      .update(JSON.stringify({ route: route.id, model: route.model ?? "", prompt: shot.prompt, seed, width: project.width, height: project.height, fps: project.fps, seconds, reference: referenceId ? options.referenceHashes.get(referenceId) : null }))
      .digest("hex")
      .slice(0, 32);
    const file = join(clipsDir, `${key}.mp4`);
    const existing = await stat(file).catch(() => undefined);
    let cached = Boolean(existing?.isFile() && existing.size > 0);
    if (!cached) {
      options.onProgress?.(`shot ${index + 1}/${project.shots.length} (${shot.id}): generating ${seconds.toFixed(2)} s with ${route.label}`);
      const partial = join(clipsDir, `${key}.partial.mp4`);
      await rm(partial, { force: true });
      try {
        await run(route.executable, buildCommandArgs(route, {
          prompt: shot.prompt, durationSeconds: seconds, width: project.width, height: project.height, fps: project.fps, seed,
          referenceImages: reference ? [reference] : [], outPath: partial,
        }), { env, timeoutMs: route.timeoutSeconds * 1_000, group: true, label: route.label, ...(options.signal ? { signal: options.signal } : {}) });
        const made = await stat(partial).catch(() => undefined);
        if (!made?.isFile() || made.size === 0) throw new VideoRenderError("render-failed", `${route.label} finished but wrote no clip for shot ${shot.id}.`);
        await rename(partial, file);
      } catch (error) {
        await rm(partial, { force: true });
        throw error;
      }
    } else options.onProgress?.(`shot ${index + 1}/${project.shots.length} (${shot.id}): reusing the clip made for the same prompt, seed and reference`);
    clips.push({ shotId: shot.id, file, sha256: await sha256File(file), cached });
  }
  // Conform: each clip to the project's size and frame rate, held on its last frame and cut to the
  // shot's exact frame count, then concatenated; the sound is the project's cue mix.
  const { width, height, fps } = project;
  const args = ["-hide_banner", "-nostdin", "-y", "-v", "error"];
  const filters: string[] = [];
  const labels: string[] = [];
  clips.forEach((clip, i) => {
    const frames = project.shots[i]!.durationFrames;
    args.push("-i", clip.file);
    filters.push(
      `[${i}:v]fps=${fps},scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1,format=yuv420p,tpad=stop_mode=clone:stop=${frames},trim=end_frame=${frames},setpts=PTS-STARTPTS[v${i}]`,
    );
    labels.push(`[v${i}]`);
  });
  filters.push(`${labels.join("")}concat=n=${labels.length}:v=1:a=0[vout]`);
  filters.push(...cueAudioFilters(timeline));
  const partial = `${options.outputPath}.partial`;
  args.push(...encodeArguments(project, filters, partial));
  await rm(partial, { force: true });
  try {
    await run(options.tools.ffmpeg, args, { timeoutMs: 600_000, group: false, label: "ffmpeg", ...(options.signal ? { signal: options.signal } : {}) });
    await options.beforeCommit?.();
    await rename(partial, options.outputPath);
  } catch (error) {
    await rm(partial, { force: true });
    throw error;
  }
  return { sha256: await sha256File(options.outputPath), frames: timeline.totalFrames, seconds: timeline.totalSeconds, clips };
}
