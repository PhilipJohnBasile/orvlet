// Host side of multi-folder projects (specs/multi-folder-projects.md): reads and writes the
// user-level file the agent runtime on this machine reads. The Host runs where the agent runs (for
// a remote workspace, on the remote host), so every folder is checked on that same machine.
// Asynchronous I/O only; atomic writes under a file lock.

import { readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { atomicWritePrivateTextFile, withFileLock } from "@orvlet/shared/node";
import {
  EMPTY_PROJECT_FOLDERS_SETTINGS_FILE,
  PROJECT_FOLDERS_SETTINGS_PATH_SEGMENTS,
  PROJECT_FOLDER_REJECTION_MESSAGES,
  checkProjectFolder,
  checkProjectFolderList,
  normalizeProjectFolderPath,
  parseProjectFoldersSettingsText,
  projectFoldersProjectKey,
  projectFoldersRequestSchema,
  projectFoldersUpdateSchema,
  serializeProjectFoldersSettingsFile,
  storedProjectFolders,
  withProjectFolders,
  type ProjectFolderStatus,
  type ProjectFoldersSettingsFile,
  type ProjectFoldersTarget,
  type ProjectFoldersView,
} from "@orvlet/shared/project-folders";

export interface ProjectFoldersSettingsOptions {
  env?: NodeJS.ProcessEnv;
  /** Test seam: absolute file path. */
  settingsPath?: string;
  /** Test seam: the home folder the rules protect. */
  homeDir?: string;
}

export class ProjectFoldersRequestError extends Error {}

function resolveHome(options: ProjectFoldersSettingsOptions): string {
  if (options.homeDir) return options.homeDir;
  const env = options.env ?? process.env;
  return env.HOME?.trim() || homedir();
}

export function resolveProjectFoldersSettingsPath(options: ProjectFoldersSettingsOptions = {}): string {
  if (options.settingsPath) return options.settingsPath;
  return join(resolveHome(options), ...PROJECT_FOLDERS_SETTINGS_PATH_SEGMENTS);
}

interface Loaded {
  file: ProjectFoldersSettingsFile | null;
  error?: string;
}

async function readProjectFoldersFile(filePath: string): Promise<Loaded> {
  let text: string;
  try {
    text = await readFile(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { file: null };
    return {
      file: null,
      error: `The project folders settings file could not be read: ${
        error instanceof Error ? error.message : String(error)
      }`,
    };
  }
  const parsed = parseProjectFoldersSettingsText(text);
  return parsed.ok ? { file: parsed.file } : { file: null, error: parsed.error };
}

async function realOrUndefined(path: string): Promise<string | undefined> {
  return realpath(path).catch(() => undefined);
}

/** The same checks the agent applies at use time: exists, is a folder, allowed after links. */
async function describeFolder(folder: string, primary: string, home: string): Promise<ProjectFolderStatus> {
  const written = checkProjectFolder(folder, { primaryFolder: primary, homeFolder: home });
  if (written) return { path: folder, problem: PROJECT_FOLDER_REJECTION_MESSAGES[written] };
  const real = await realOrUndefined(folder);
  const info = real ? await stat(real).catch(() => undefined) : undefined;
  if (!real || !info) return { path: folder, problem: "The folder does not exist." };
  if (!info.isDirectory()) return { path: folder, problem: "This is not a folder." };
  const resolved = checkProjectFolder(real, {
    primaryFolder: (await realOrUndefined(primary)) ?? primary,
    homeFolder: (await realOrUndefined(home)) ?? home,
  });
  return resolved ? { path: folder, problem: PROJECT_FOLDER_REJECTION_MESSAGES[resolved] } : { path: folder };
}

function targetOf(value: { workspacePath?: string; workspaceIdentity?: string }): ProjectFoldersTarget {
  return {
    ...(value.workspacePath ? { workspacePath: value.workspacePath } : {}),
    ...(value.workspaceIdentity ? { workspaceIdentity: value.workspaceIdentity } : {}),
  };
}

export function createProjectFoldersSettingsAccess(options: ProjectFoldersSettingsOptions = {}) {
  const filePath = resolveProjectFoldersSettingsPath(options);
  const home = resolveHome(options);

  async function toView(loaded: Loaded, target: ProjectFoldersTarget): Promise<ProjectFoldersView> {
    const key = projectFoldersProjectKey(target);
    const primary = target.workspacePath ? normalizeProjectFolderPath(target.workspacePath) : null;
    const stored = storedProjectFolders(loaded.file, key);
    const folders = primary
      ? await Promise.all(stored.map((folder) => describeFolder(folder, primary, home)))
      : stored.map((path) => ({ path }));
    return {
      filePath,
      key,
      primaryFolder: primary,
      folders,
      ...(loaded.error ? { error: loaded.error } : {}),
    };
  }

  return {
    filePath,

    async get(request: unknown = {}): Promise<ProjectFoldersView> {
      const target = targetOf(projectFoldersRequestSchema.parse(request ?? {}));
      return toView(await readProjectFoldersFile(filePath), target);
    },

    /**
     * Replaces the project's additional folders. Every folder must exist on this machine, be a
     * folder and pass the rules both as written and after resolving links; otherwise nothing is
     * written and the error names the folder.
     */
    async set(update: unknown): Promise<ProjectFoldersView> {
      const parsed = projectFoldersUpdateSchema.parse(update);
      const target = targetOf(parsed);
      const key = projectFoldersProjectKey(target);
      if (!key) throw new ProjectFoldersRequestError("A project path or identity is required.");
      const primary = normalizeProjectFolderPath(parsed.workspacePath);
      if (!primary) throw new ProjectFoldersRequestError("The project folder must be an absolute path.");
      const checked = checkProjectFolderList(parsed.folders, { primaryFolder: primary, homeFolder: home });
      if (!checked.ok) {
        throw new ProjectFoldersRequestError(`${checked.folder}: ${PROJECT_FOLDER_REJECTION_MESSAGES[checked.reason]}`);
      }
      for (const folder of checked.folders) {
        const status = await describeFolder(folder, primary, home);
        if (status.problem) throw new ProjectFoldersRequestError(`${folder}: ${status.problem}`);
      }
      return withFileLock(filePath, async () => {
        const loaded = await readProjectFoldersFile(filePath);
        if (loaded.error) {
          // Never replace a file that cannot be read back; the user fixes or removes it first.
          throw new ProjectFoldersRequestError(`${loaded.error} Fix or remove ${filePath}, then try again.`);
        }
        const next = withProjectFolders(loaded.file ?? EMPTY_PROJECT_FOLDERS_SETTINGS_FILE, key, checked.folders);
        await atomicWritePrivateTextFile(filePath, serializeProjectFoldersSettingsFile(next));
        return toView({ file: next }, target);
      });
    },
  };
}

export type ProjectFoldersSettingsAccess = ReturnType<typeof createProjectFoldersSettingsAccess>;
