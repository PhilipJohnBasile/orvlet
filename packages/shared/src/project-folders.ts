/**
 * Multi-folder projects (specs/multi-folder-projects.md): the additional folders of a project,
 * shared by the Host (which writes the user-level file through the workspace-scoped system
 * service), the agent runtime (which reads it before confining commands and checking paths) and
 * the renderer (which shows and edits the list).
 *
 * Pure: no file system or process access. Every rule here is lexical; the Host and the agent apply
 * the same rules again to real paths (`realpath`) before a folder widens anything.
 */
import { z } from "zod";

export const PROJECT_FOLDERS_SETTINGS_VERSION = 1;

/** File name inside `~/.orvlet/cli/` on the machine where the agent runs. */
export const PROJECT_FOLDERS_SETTINGS_FILE_NAME = "project-folders.json";
export const PROJECT_FOLDERS_SETTINGS_PATH_SEGMENTS = [
  ".orvlet",
  "cli",
  PROJECT_FOLDERS_SETTINGS_FILE_NAME,
] as const;

/** Additional folders one project may have (the primary folder is not counted). */
export const MAX_PROJECT_ADDITIONAL_FOLDERS = 16;

const MAX_PATH_LENGTH = 4096;

/**
 * Folders below the home folder that can never be a project folder, because making them writable
 * for a sandboxed command or "inside the project" for the approval reviewer would expose
 * credentials or Orvlet's own data.
 */
export const PROJECT_FOLDER_FORBIDDEN_HOME_SEGMENTS: readonly (readonly string[])[] = [
  [".ssh"],
  [".gnupg"],
  [".aws"],
  [".orvlet"],
  ["Library", "Keychains"],
];

const projectKeySchema = z.string().trim().min(1).max(MAX_PATH_LENGTH);
const folderPathSchema = z.string().min(1).max(MAX_PATH_LENGTH);

const projectFoldersEntrySchema = z.strictObject({
  folders: z.array(folderPathSchema).max(MAX_PROJECT_ADDITIONAL_FOLDERS),
});

export const projectFoldersSettingsFileSchema = z.strictObject({
  version: z.literal(PROJECT_FOLDERS_SETTINGS_VERSION),
  projects: z.record(projectKeySchema, projectFoldersEntrySchema),
});
export type ProjectFoldersSettingsFile = z.infer<typeof projectFoldersSettingsFileSchema>;

export const EMPTY_PROJECT_FOLDERS_SETTINGS_FILE: ProjectFoldersSettingsFile = Object.freeze({
  version: PROJECT_FOLDERS_SETTINGS_VERSION,
  projects: Object.freeze({}) as ProjectFoldersSettingsFile["projects"],
}) as ProjectFoldersSettingsFile;

export interface ProjectFoldersTarget {
  workspacePath?: string | null;
  workspaceIdentity?: string | null;
}

const WINDOWS_DRIVE_PREFIX = /^[A-Za-z]:[\\/]/u;

function stripTrailingSeparators(value: string): string {
  let result = value;
  const minLen = WINDOWS_DRIVE_PREFIX.test(result) ? 3 : 1;
  while (result.length > minLen && (result.endsWith("/") || result.endsWith("\\"))) {
    result = result.slice(0, -1);
  }
  return result;
}

/** The project key: `workspaceIdentity?.trim() || workspacePath`, without a trailing separator. */
export function projectFoldersProjectKey(target: ProjectFoldersTarget): string | null {
  const identity = target.workspaceIdentity?.trim();
  if (identity) return identity;
  const path = target.workspacePath?.trim();
  return path ? stripTrailingSeparators(path) : null;
}

/** Normalizes an absolute POSIX or Windows drive path: collapses `.`, `..` and repeated separators. */
export function normalizeProjectFolderPath(value: string): string | null {
  const trimmed = value.trim();
  if (trimmed.includes("\0")) return null;
  const isWinDrive = WINDOWS_DRIVE_PREFIX.test(trimmed);
  if (!trimmed.startsWith("/") && !isWinDrive) return null;
  const drive = isWinDrive ? `${trimmed[0]!.toUpperCase()}:` : "";
  const rest = isWinDrive ? trimmed.slice(2).replace(/\\/gu, "/") : trimmed;
  const segments: string[] = [];
  for (const segment of rest.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      segments.pop();
      continue;
    }
    segments.push(segment);
  }
  return isWinDrive ? `${drive}/${segments.join("/")}` : `/${segments.join("/")}`;
}

/** True when `child` is `parent` or below it. Both must already be normalized. */
export function isSameOrInsideFolder(child: string, parent: string): boolean {
  const c = WINDOWS_DRIVE_PREFIX.test(child) ? child.replace(/\\/gu, "/").toLowerCase() : child;
  const p = WINDOWS_DRIVE_PREFIX.test(parent) ? parent.replace(/\\/gu, "/").toLowerCase() : parent;
  if (c === p) return true;
  const prefix = p.endsWith("/") ? p : `${p}/`;
  return c.startsWith(prefix);
}

/** True when `path` is inside (or equal to) any of the roots. Lexical; normalizes both sides. */
export function isPathInsideAnyProjectFolder(path: string, roots: readonly string[]): boolean {
  const normalized = normalizeProjectFolderPath(path);
  if (!normalized) return false;
  return roots.some((root) => {
    const normalizedRoot = normalizeProjectFolderPath(root);
    return normalizedRoot !== null && isSameOrInsideFolder(normalized, normalizedRoot);
  });
}

export type ProjectFolderRejection =
  | "not_absolute"
  | "root"
  | "home_or_parent"
  | "sensitive"
  | "primary"
  | "inside_primary"
  | "contains_primary"
  | "duplicate"
  | "nested"
  | "too_many";

export const PROJECT_FOLDER_REJECTION_MESSAGES: Record<ProjectFolderRejection, string> = {
  not_absolute: "Use an absolute folder path.",
  root: "The whole disk cannot be a project folder.",
  home_or_parent: "Your home folder, or a folder that contains it, cannot be a project folder.",
  sensitive: "This folder holds credentials or Orvlet's own data and cannot be a project folder.",
  primary: "This is already the project's main folder.",
  inside_primary: "This folder is already inside the project's main folder.",
  contains_primary: "This folder contains the project's main folder. Open it as its own project instead.",
  duplicate: "This folder is already in the list.",
  nested: "This folder is inside, or contains, another folder of the project.",
  too_many: `A project can have at most ${MAX_PROJECT_ADDITIONAL_FOLDERS} additional folders.`,
};

export interface ProjectFolderCheckContext {
  /** The primary folder (the project's workspace path), normalized or raw. */
  primaryFolder: string;
  /** The user's home folder on the machine where the agent runs. */
  homeFolder: string;
}

/**
 * Why a folder cannot be an additional folder of this project, or null when it can. Lexical: the
 * caller applies it to the path as written and again to its real path.
 */
export function checkProjectFolder(
  folder: string,
  context: ProjectFolderCheckContext,
): ProjectFolderRejection | null {
  const path = normalizeProjectFolderPath(folder);
  if (!path) return "not_absolute";
  if (path === "/" || /^[A-Za-z]:\/$/u.test(path)) return "root";
  const home = normalizeProjectFolderPath(context.homeFolder);
  if (home && isSameOrInsideFolder(home, path)) return "home_or_parent";
  if (home) {
    for (const segments of PROJECT_FOLDER_FORBIDDEN_HOME_SEGMENTS) {
      if (isSameOrInsideFolder(path, `${home === "/" ? "" : home}/${segments.join("/")}`)) return "sensitive";
    }
  }
  const primary = normalizeProjectFolderPath(context.primaryFolder);
  if (primary) {
    if (path === primary) return "primary";
    if (isSameOrInsideFolder(path, primary)) return "inside_primary";
    if (isSameOrInsideFolder(primary, path)) return "contains_primary";
  }
  return null;
}

/**
 * Checks a whole list in order: each folder by `checkProjectFolder`, then duplicates and folders
 * nested in one another, then the size limit. Returns the normalized folders or the first problem.
 */
export function checkProjectFolderList(
  folders: readonly string[],
  context: ProjectFolderCheckContext,
):
  | { ok: true; folders: string[] }
  | { ok: false; folder: string; reason: ProjectFolderRejection } {
  const accepted: string[] = [];
  for (const folder of folders) {
    const reason = checkProjectFolder(folder, context);
    if (reason) return { ok: false, folder, reason };
    const path = normalizeProjectFolderPath(folder)!;
    if (accepted.includes(path)) return { ok: false, folder, reason: "duplicate" };
    if (accepted.some((other) => isSameOrInsideFolder(path, other) || isSameOrInsideFolder(other, path))) {
      return { ok: false, folder, reason: "nested" };
    }
    accepted.push(path);
  }
  if (accepted.length > MAX_PROJECT_ADDITIONAL_FOLDERS) {
    return { ok: false, folder: folders[MAX_PROJECT_ADDITIONAL_FOLDERS] ?? "", reason: "too_many" };
  }
  return { ok: true, folders: accepted };
}

export function parseProjectFoldersSettingsText(
  text: string,
): { ok: true; file: ProjectFoldersSettingsFile } | { ok: false; error: string } {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return { ok: false, error: "The project folders settings file is not valid JSON." };
  }
  const parsed = projectFoldersSettingsFileSchema.safeParse(json);
  return parsed.success
    ? { ok: true, file: parsed.data }
    : { ok: false, error: "The project folders settings file has an unexpected format." };
}

export function serializeProjectFoldersSettingsFile(file: ProjectFoldersSettingsFile): string {
  return `${JSON.stringify(projectFoldersSettingsFileSchema.parse(file), null, 2)}\n`;
}

/** The folders stored for exactly this key (no path matching; see the spec). */
export function storedProjectFolders(file: ProjectFoldersSettingsFile | null, key: string | null): string[] {
  if (!file || !key) return [];
  return [...(file.projects[key]?.folders ?? [])];
}

export function withProjectFolders(
  file: ProjectFoldersSettingsFile,
  key: string,
  folders: readonly string[],
): ProjectFoldersSettingsFile {
  const projects = { ...file.projects };
  if (folders.length > 0) projects[key] = { folders: [...folders] };
  else delete projects[key];
  return { ...file, projects };
}

/**
 * Keys tried against `projects`, in order. The identity always comes first. Only a local workspace
 * (no identity, or an identity equal to its path) also tries its path; a remote identity never
 * matches a path key, and a path never matches a remote identity (AGENTS.md, workspace identity).
 */
export function projectFoldersCandidateKeys(target: ProjectFoldersTarget): string[] {
  const keys: string[] = [];
  const identity = target.workspaceIdentity?.trim();
  const path = target.workspacePath?.trim() ? stripTrailingSeparators(target.workspacePath.trim()) : undefined;
  if (identity) keys.push(identity);
  const isLocal = !identity || identity === path || stripTrailingSeparators(identity) === path;
  if (isLocal && path && !keys.includes(path)) keys.push(path);
  return keys;
}

export const projectFoldersRequestSchema = z.strictObject({
  workspacePath: z.string().trim().min(1).max(MAX_PATH_LENGTH).optional(),
  workspaceIdentity: z.string().trim().min(1).max(MAX_PATH_LENGTH).optional(),
});
export type ProjectFoldersRequest = z.infer<typeof projectFoldersRequestSchema>;

export const projectFoldersUpdateSchema = z.strictObject({
  workspacePath: z.string().trim().min(1).max(MAX_PATH_LENGTH),
  workspaceIdentity: z.string().trim().min(1).max(MAX_PATH_LENGTH).optional(),
  folders: z.array(folderPathSchema).max(MAX_PROJECT_ADDITIONAL_FOLDERS),
});
export type ProjectFoldersUpdate = z.infer<typeof projectFoldersUpdateSchema>;

export interface ProjectFolderStatus {
  path: string;
  /** Absent: usable. Otherwise why the agent ignores it now (it may have been moved or deleted). */
  problem?: string;
}

export interface ProjectFoldersView {
  filePath: string;
  key: string | null;
  primaryFolder: string | null;
  folders: ProjectFolderStatus[];
  error?: string;
}

/** What the agent uses for a workspace (specs/multi-folder-projects.md, "Agent"). */
export interface ProjectFoldersState {
  /** Real paths of the usable additional folders, in the stored order. */
  folders: string[];
  /** Folders that were ignored and why (missing, not a folder, not allowed after resolving links). */
  ignored: Array<{ path: string; reason: string }>;
  /** Set when the settings file could not be read; `folders` is empty then. */
  settingsError?: string;
}

export function emptyProjectFoldersState(): ProjectFoldersState {
  return { folders: [], ignored: [] };
}
