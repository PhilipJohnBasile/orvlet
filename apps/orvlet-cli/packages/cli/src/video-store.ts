// Project files, provider registry and render records of `orvlet video` (specs/video-creation.md).
import { access, constants, readFile, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { z } from "zod";
import { atomicWritePrivateTextFile, withFileLock } from "@orvlet/shared/node";
import { parseVideoProject, secondsToFrames, usedReferences, type VideoProject } from "@orvlet/shared/video-project";
import { commandRoutesFileSchema, type CommandRouteConfig } from "@orvlet/shared/movie-command-routes";
import {
  commandVideoProvider,
  LOCAL_SYNTHETIC_VIDEO_PROVIDER_ID,
  localSyntheticVideoProvider,
  type VideoProviderDescriptor,
} from "@orvlet/shared/video-providers";
import { detectVideoTools, type VideoTools } from "./video-render.js";

export const PROJECT_FILE = "video-project.json";

export interface VideoCommandContext {
  argv: readonly string[];
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
  env: NodeJS.ProcessEnv;
  cwd: string;
  signal?: AbortSignal;
  /** Test seam: runs after ffmpeg finishes and before the consent re-check that keeps the output. */
  beforeCommitHook?: () => Promise<void>;
}

export class VideoUsageError extends Error {}

const registryFileSchema = z.array(
  z
    .object({
      id: z.string().min(1).max(80),
      label: z.string().min(1).max(160),
      status: z.enum(["available", "unavailable", "retired"]),
      notice: z.string().max(500).optional(),
      capabilities: z
        .object({
          maxShots: z.number().int().min(1),
          maxShotSeconds: z.number().min(1),
          maxTotalSeconds: z.number().min(1),
          audio: z.boolean(),
          references: z.boolean(),
          generative: z.boolean(),
        })
        .strict(),
    })
    .strict(),
);

/** The movie command route file (specs/movie-projects.md, "Command routes"): `~/.orvlet/movie-routes/v1/routes.json`. */
export function defaultRoutesFile(env: NodeJS.ProcessEnv): string {
  return join(env.HOME?.trim() || homedir(), ".orvlet", "movie-routes", "v1", "routes.json");
}

/** Local video-model routes the user declared; a missing file is no routes, a bad one is reported. */
export async function loadVideoRoutes(file: string): Promise<{ routes: CommandRouteConfig[]; problem?: string }> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? { routes: [] } : { routes: [], problem: `The route file ${file} could not be read.` };
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { routes: [], problem: `The route file ${file} is not valid JSON; no video-model provider is offered.` };
  }
  const parsed = commandRoutesFileSchema.safeParse(value);
  if (!parsed.success) return { routes: [], problem: `The route file ${file} is invalid: ${parsed.error.issues[0]?.message ?? ""}` };
  return { routes: parsed.data.routes };
}

export async function loadRegistry(
  context: VideoCommandContext,
  registryFile: string | undefined,
  routesFile?: string,
): Promise<{ providers: VideoProviderDescriptor[]; tools: VideoTools | undefined; routes: Map<string, CommandRouteConfig>; routesProblem?: string }> {
  const detected = await detectVideoTools(context.env);
  const providers: VideoProviderDescriptor[] = [localSyntheticVideoProvider({ ffmpeg: !!detected.ffmpeg, ffprobe: !!detected.ffprobe })];
  // Local video models the user declared as command routes, LTX-Video among them.
  const loadedRoutes = await loadVideoRoutes(routesFile ? resolve(context.cwd, routesFile) : defaultRoutesFile(context.env));
  const routes = new Map<string, CommandRouteConfig>();
  for (const route of loadedRoutes.routes) {
    const executable = await access(route.executable, constants.X_OK).then(() => true, () => false);
    const provider = commandVideoProvider({ ...route, executable });
    if (!provider) continue;
    providers.push(provider);
    routes.set(route.id, route);
  }
  if (registryFile) {
    let text: string;
    try {
      text = await readFile(resolve(context.cwd, registryFile), "utf8");
    } catch {
      throw new VideoUsageError(`Cannot read the provider registry file ${registryFile}.`);
    }
    const parsed = registryFileSchema.safeParse(JSON.parse(text));
    if (!parsed.success) throw new VideoUsageError(`The provider registry ${registryFile} is invalid: ${parsed.error.issues[0]?.message ?? ""}`);
    for (const entry of parsed.data) {
      if (entry.id === LOCAL_SYNTHETIC_VIDEO_PROVIDER_ID || routes.has(entry.id)) continue;
      providers.push(entry);
    }
  }
  return {
    providers,
    tools: detected.ffmpeg && detected.ffprobe ? { ffmpeg: detected.ffmpeg, ffprobe: detected.ffprobe } : undefined,
    routes,
    ...(loadedRoutes.problem ? { routesProblem: loadedRoutes.problem } : {}),
  };
}

export async function loadProject(directory: string): Promise<VideoProject> {
  let text: string;
  try {
    text = await readFile(join(directory, PROJECT_FILE), "utf8");
  } catch {
    throw new VideoUsageError(`No ${PROJECT_FILE} in ${directory}. Run "orvlet video init" first.`);
  }
  return parseVideoProject(JSON.parse(text));
}

export async function saveProject(directory: string, project: VideoProject): Promise<void> {
  await atomicWritePrivateTextFile(join(directory, PROJECT_FILE), `${JSON.stringify(project, null, 2)}\n`);
}

/** Read-modify-write under the project's file lock. */
export async function updateProject(directory: string, change: (project: VideoProject) => VideoProject): Promise<VideoProject> {
  return await withFileLock(join(directory, PROJECT_FILE), async () => {
    const next = change(await loadProject(directory));
    await saveProject(directory, next);
    return next;
  });
}

export function frames(project: VideoProject, value: string | undefined, label: string): number {
  if (value === undefined) throw new VideoUsageError(`${label} is required.`);
  return secondsToFrames(Number(value), project.fps);
}

export function list(value: string | undefined): string[] {
  return value ? value.split(",").map((v) => v.trim()).filter(Boolean) : [];
}

export interface RenderRecord {
  revisionId: string;
  fingerprint: string;
  providerId: string;
  file: string;
  sha256: string;
  frames: number;
  references: { id: string; sha256: string }[];
  renderedAt: string;
  /** Generative providers: the clip each shot was made from, in shot order (`renders/clips/`). */
  clips?: { shotId: string; file: string; sha256: string; cached: boolean }[];
}

export const renderDir = (directory: string) => join(directory, "renders");
export const recordPath = (directory: string, revisionId: string) => join(renderDir(directory), `${revisionId}.json`);
export const draftPath = (directory: string, revisionId: string) => join(renderDir(directory), `${revisionId}.mp4`);

export async function referencePathsFor(directory: string, project: VideoProject): Promise<Map<string, string>> {
  const paths = new Map<string, string>();
  for (const reference of usedReferences(project)) {
    const path = join(directory, "references", `${reference.id}${reference.sourceName.slice(reference.sourceName.lastIndexOf("."))}`);
    paths.set(reference.id, path);
  }
  return paths;
}

export function fail(context: VideoCommandContext, code: string, message: string, json: boolean): number {
  if (json) context.stdout.write(`${JSON.stringify({ ok: false, code, message }, null, 2)}\n`);
  else context.stderr.write(`${code}: ${message}\n`);
  return code === "usage" ? 1 : 2;
}

export async function discardRender(directory: string, revisionId: string): Promise<void> {
  await rm(draftPath(directory, revisionId), { force: true });
  await rm(`${draftPath(directory, revisionId)}.partial`, { force: true });
  await rm(recordPath(directory, revisionId), { force: true });
}

