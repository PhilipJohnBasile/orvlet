// Confined workspace persistence for video storyboards (specs/video-storyboards-row2643.md).
import { randomBytes } from "node:crypto";
import { mkdir, readdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  isRemoteWorkspaceIdentity,
  mediaWorkspaceRefSchema,
  videoStoryboardSchema,
  type MediaWorkspaceRef,
  type VideoStoryboard,
} from "@orvlet/shared";

export const STORYBOARDS_REL_ROOT = ".orvlet/storyboards";
export const STORYBOARD_FILE_NAME = "storyboard.json";

export interface AdmittedStoryboardWorkspace {
  root: string;
  workspaceIdentity: string;
  workspacePath: string;
}

export function isPathInside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
}

export async function admitStoryboardWorkspace(
  workspace: MediaWorkspaceRef,
  ownsRemoteWorkspaces: boolean,
): Promise<AdmittedStoryboardWorkspace> {
  const parsed = mediaWorkspaceRefSchema.parse(workspace);
  const identity = parsed.workspaceIdentity?.trim();
  if (identity && !ownsRemoteWorkspaces && isRemoteWorkspaceIdentity(identity)) {
    throw new Error("This project is on a remote host; its own Host owns its video storyboards.");
  }
  if (!isAbsolute(parsed.workspacePath)) {
    throw new Error("The project folder must be an absolute path.");
  }
  const root = await realpath(parsed.workspacePath);
  return {
    root,
    workspacePath: parsed.workspacePath,
    workspaceIdentity: identity || parsed.workspacePath,
  };
}

/** Resolves an existing workspace-relative file inside `root`, rejecting symlinks that escape `root`. */
export async function resolveExistingWorkspaceFile(root: string, relPath: string, what: string): Promise<string> {
  const trimmed = relPath.trim();
  if (!trimmed || isAbsolute(trimmed) || trimmed.split(/[\\/]/u).includes("..")) {
    throw new Error(`Give the ${what} as a path inside the project.`);
  }
  let real: string;
  try {
    real = await realpath(resolve(root, trimmed));
  } catch {
    throw new Error(`The ${what} "${trimmed}" was not found in the project.`);
  }
  if (!isPathInside(root, real)) {
    throw new Error(`The ${what} "${trimmed}" resolves outside the project.`);
  }
  const info = await stat(real);
  if (!info.isFile()) {
    throw new Error(`The ${what} "${trimmed}" is not a file.`);
  }
  return real;
}

export function storyboardBaseDir(root: string): string {
  return join(root, ".orvlet", "storyboards");
}

export function storyboardDirPath(root: string, storyboardId: string): string {
  if (!/^[a-zA-Z0-9_-]{6,64}$/u.test(storyboardId)) {
    throw new Error("Invalid storyboard id.");
  }
  const base = storyboardBaseDir(root);
  const dir = resolve(base, storyboardId);
  if (!isPathInside(base, dir)) {
    throw new Error("Storyboard path escapes the project.");
  }
  return dir;
}

export function toWorkspaceRelativePosix(root: string, absolutePath: string): string {
  if (!isPathInside(root, absolutePath)) {
    throw new Error("Storyboard artifact path escapes the project.");
  }
  return relative(root, absolutePath).split(sep).join("/");
}

export async function writeAtomicPrivateFile(path: string, content: string | Uint8Array): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.${randomBytes(4).toString("hex")}.partial`;
  try {
    await writeFile(temp, content, { mode: 0o600, flag: "wx" });
    await rename(temp, path);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
}

export async function saveStoryboardRecord(root: string, storyboard: VideoStoryboard): Promise<void> {
  const validated = videoStoryboardSchema.parse(storyboard);
  const dir = storyboardDirPath(root, validated.id);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await writeAtomicPrivateFile(join(dir, STORYBOARD_FILE_NAME), `${JSON.stringify(validated, null, 2)}\n`);
}

export async function loadStoryboardRecord(
  root: string,
  storyboardId: string,
  workspaceIdentity: string,
): Promise<VideoStoryboard | null> {
  const filePath = join(storyboardDirPath(root, storyboardId), STORYBOARD_FILE_NAME);
  let raw: string;
  try {
    raw = await readFile(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(raw);
  } catch {
    return null;
  }
  const parsed = videoStoryboardSchema.safeParse(parsedJson);
  if (!parsed.success) return null;
  if (parsed.data.workspaceIdentity !== workspaceIdentity) return null;
  return parsed.data;
}

export async function listStoryboardRecords(root: string, workspaceIdentity: string): Promise<VideoStoryboard[]> {
  const base = storyboardBaseDir(root);
  let entries: string[];
  try {
    entries = await readdir(base);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const results: VideoStoryboard[] = [];
  for (const entry of entries) {
    if (!/^[a-zA-Z0-9_-]{6,64}$/u.test(entry)) continue;
    const record = await loadStoryboardRecord(root, entry, workspaceIdentity).catch(() => null);
    if (record) results.push(record);
  }
  return results.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export async function deleteStoryboardDir(root: string, storyboardId: string): Promise<void> {
  await rm(storyboardDirPath(root, storyboardId), { recursive: true, force: true });
}
