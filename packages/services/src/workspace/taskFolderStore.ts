/**
 * Durable atomic Host store for multi-repository project configurations and coordinated
 * `TaskFolderManifest` records (specs/multi-folder-projects.md, row 3289).
 *
 * Strictly keyed by `workspaceIdentity?.trim() || workspacePath` + `taskId`: two remote workspaces
 * or a remote workspace and a local workspace sharing a path string never merge state.
 */
import { realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { atomicWritePrivateTextFile, isPathInsideOrEqual, withFileLock } from "@orvlet/shared/node";
import {
  EMPTY_TASK_FOLDERS_STORE_FILE,
  PROJECT_TRACKED_REPOSITORIES_MAX,
  resolveTaskFolderProjectKey,
  storedTaskFolderManifestSchema,
  stripTrailingSlashes,
  taskFolderManifestSchema,
  taskFoldersStoreFileSchema,
  trackedRepositorySchema,
  type TaskFolderManifest,
  type TaskFolderProjectEntry,
  type TaskFoldersStoreFile,
  type TaskFolderWorkspaceTarget,
  type TrackedRepository,
} from "@orvlet/shared/task-folders";
import { getAppConfigDir } from "../paths.js";
import { checkTaskDirectory, readTaskFolderFile } from "./taskFolderSafety.js";
import { discoverProjectRepositories } from "./workspaceFolderDiscovery.js";

export const TASK_FOLDERS_STORE_FILE_NAME = "task-folders.json";

export class TaskFolderStoreError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "TaskFolderStoreError";
  }
}

export interface TaskFolderStoreOptions {
  /** Explicit store file path (defaults to `<dataBaseDir>/.orvlet/v2/task-folders.json`). */
  filePath?: string;
}

async function resolveRealOrNearestParent(targetPath: string): Promise<string> {
  const absolute = resolve(targetPath);
  try {
    return await realpath(absolute);
  } catch {
    const parent = dirname(absolute);
    if (parent === absolute) return absolute;
    return join(await resolveRealOrNearestParent(parent), basename(absolute));
  }
}

async function readStoreFile(filePath: string): Promise<TaskFoldersStoreFile> {
  let raw: string;
  try {
    await checkTaskDirectory(dirname(filePath), dirname(filePath));
    raw = await readTaskFolderFile(filePath, 64 * 1024 * 1024);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return EMPTY_TASK_FOLDERS_STORE_FILE;
    throw new TaskFolderStoreError(
      `Could not read task folders store at ${filePath}: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(raw);
  } catch (error) {
    throw new TaskFolderStoreError(
      `Task folders store at ${filePath} is not valid JSON. Fix or remove it before retrying.`,
      { cause: error },
    );
  }
  const validated = taskFoldersStoreFileSchema.safeParse(parsedJson);
  if (!validated.success) {
    throw new TaskFolderStoreError(
      `Task folders store at ${filePath} failed schema validation: ${validated.error.message}`,
    );
  }
  for (const [key, project] of Object.entries(validated.data.projects)) {
    if (project.projectKey !== key || resolveTaskFolderProjectKey(project) !== key) {
      throw new TaskFolderStoreError("The stored project does not match its owner.");
    }
    for (const [id, manifest] of Object.entries(project.taskFolders)) {
      if (id !== manifest.taskId || manifest.projectKey !== key || resolveTaskFolderProjectKey(manifest) !== key) {
        throw new TaskFolderStoreError("A stored task folder does not match its owner or ID.");
      }
    }
  }
  return validated.data;
}

async function writeStoreFile(filePath: string, store: TaskFoldersStoreFile): Promise<void> {
  const validated = taskFoldersStoreFileSchema.parse(store);
  const bytes = `${JSON.stringify(validated, null, 2)}\n`;
  if (Buffer.byteLength(bytes) > 64 * 1024 * 1024) throw new TaskFolderStoreError("The task-folder store is full.");
  await atomicWritePrivateTextFile(filePath, bytes);
}

function createEmptyProjectEntry(target: TaskFolderWorkspaceTarget): TaskFolderProjectEntry {
  const projectKey = resolveTaskFolderProjectKey(target);
  const normalizedPath = stripTrailingSlashes(target.workspacePath);
  const identity = target.workspaceIdentity?.trim();
  return {
    workspacePath: normalizedPath,
    ...(identity ? { workspaceIdentity: identity } : {}),
    projectKey,
    trackedRepositories: [],
    exclusions: [],
    taskFolders: {},
  };
}

function isProjectEntryEmpty(entry: TaskFolderProjectEntry): boolean {
  return (
    entry.trackedRepositories.length === 0 &&
    entry.exclusions.length === 0 &&
    Object.keys(entry.taskFolders).length === 0
  );
}

export async function resolveProjectCandidateRepositories(
  store: TaskFolderStore,
  target: TaskFolderWorkspaceTarget,
  realProjectRoot: string,
  extraTrackedFolders?: readonly string[],
): Promise<Map<string, TrackedRepository>> {
  const exclusions = await store.getExclusions(target);
  const candidateMap = new Map<string, TrackedRepository>();
  for (const entry of await store.getTrackedRepositories(target)) {
    const real = await realpath(resolve(entry.path)).catch(() => resolve(entry.path));
    candidateMap.set(real, { ...entry, path: real });
  }
  if (extraTrackedFolders) {
    for (const folder of extraTrackedFolders) {
      const real = await realpath(resolve(folder)).catch(() => resolve(folder));
      if (!candidateMap.has(real)) candidateMap.set(real, { path: real, name: basename(real) || "repository" });
    }
  } else if (candidateMap.size === 0) {
    for (const repo of await discoverProjectRepositories(realProjectRoot, { exclusions })) {
      candidateMap.set(repo.realPath, { path: repo.realPath, name: repo.name, discovered: true });
    }
  }
  return candidateMap;
}

export interface TaskFolderStore {
  readonly filePath: string;
  getTrackedRepositories(target: TaskFolderWorkspaceTarget): Promise<TrackedRepository[]>;
  setTrackedRepositories(target: TaskFolderWorkspaceTarget, repositories: readonly TrackedRepository[]): Promise<TrackedRepository[]>;
  getExclusions(target: TaskFolderWorkspaceTarget): Promise<string[]>;
  setExclusions(target: TaskFolderWorkspaceTarget, exclusions: readonly string[]): Promise<string[]>;
  getTaskFolder(target: TaskFolderWorkspaceTarget, taskId: string): Promise<TaskFolderManifest | null>;
  listTaskFolders(target: TaskFolderWorkspaceTarget): Promise<TaskFolderManifest[]>;
  findTaskFolderByPath(targetPath: string, workspaceIdentity?: string | null): Promise<TaskFolderManifest | null>;
  putTaskFolder(manifest: TaskFolderManifest): Promise<TaskFolderManifest>;
  deleteTaskFolder(target: TaskFolderWorkspaceTarget, taskId: string): Promise<boolean>;
}

export function createTaskFolderStore(options: TaskFolderStoreOptions = {}): TaskFolderStore {
  const filePath = options.filePath ? resolve(options.filePath) : join(getAppConfigDir(), TASK_FOLDERS_STORE_FILE_NAME);

  async function mutateProject<R>(
    target: TaskFolderWorkspaceTarget,
    mutator: (entry: TaskFolderProjectEntry) => Promise<R> | R,
  ): Promise<R> {
    const projectKey = resolveTaskFolderProjectKey(target);
    return withFileLock(filePath, async () => {
      const current = await readStoreFile(filePath);
      const existing = current.projects[projectKey] ?? createEmptyProjectEntry(target);
      const draft: TaskFolderProjectEntry = {
        ...existing,
        workspacePath: stripTrailingSlashes(target.workspacePath),
        ...(target.workspaceIdentity?.trim() ? { workspaceIdentity: target.workspaceIdentity.trim() } : {}),
        projectKey,
        trackedRepositories: [...existing.trackedRepositories],
        exclusions: [...existing.exclusions],
        taskFolders: { ...existing.taskFolders },
      };
      const result = await mutator(draft);
      const nextProjects = { ...current.projects };
      if (isProjectEntryEmpty(draft)) delete nextProjects[projectKey];
      else nextProjects[projectKey] = draft;
      await writeStoreFile(filePath, { version: current.version, projects: nextProjects });
      return result;
    });
  }

  return {
    filePath,
    async getTrackedRepositories(target) {
      const store = await readStoreFile(filePath);
      return [...(store.projects[resolveTaskFolderProjectKey(target)]?.trackedRepositories ?? [])];
    },
    async setTrackedRepositories(target, repositories) {
      if (repositories.length > PROJECT_TRACKED_REPOSITORIES_MAX) {
        throw new TaskFolderStoreError(`A project may track at most ${PROJECT_TRACKED_REPOSITORIES_MAX} repositories.`);
      }
      const deduped = new Map<string, TrackedRepository>();
      for (const repo of repositories) {
        const parsed = trackedRepositorySchema.parse({ ...repo, path: stripTrailingSlashes(repo.path) });
        deduped.set(parsed.path, parsed);
      }
      const nextList = [...deduped.values()];
      return mutateProject(target, (entry) => {
        entry.trackedRepositories = nextList;
        return [...nextList];
      });
    },
    async getExclusions(target) {
      const store = await readStoreFile(filePath);
      return [...(store.projects[resolveTaskFolderProjectKey(target)]?.exclusions ?? [])];
    },
    async setExclusions(target, exclusions) {
      const cleaned = [...new Set(exclusions.map((item) => item.trim()).filter((item) => item.length > 0 && !item.includes("\0")))];
      return mutateProject(target, (entry) => {
        entry.exclusions = cleaned;
        return [...cleaned];
      });
    },
    async getTaskFolder(target, taskId) {
      const store = await readStoreFile(filePath);
      const tasks = store.projects[resolveTaskFolderProjectKey(target)]?.taskFolders;
      return tasks && Object.hasOwn(tasks, taskId.trim()) ? tasks[taskId.trim()] ?? null : null;
    },
    async listTaskFolders(target) {
      const store = await readStoreFile(filePath);
      const map = store.projects[resolveTaskFolderProjectKey(target)]?.taskFolders ?? {};
      return Object.values(map).sort((a, b) => a.taskId.localeCompare(b.taskId));
    },
    async findTaskFolderByPath(targetPath, workspaceIdentity) {
      if (!isAbsolute(targetPath)) return null;
      const named = resolve(targetPath);
      const resolvedTarget = await resolveRealOrNearestParent(named);
      const requestedIdentity = workspaceIdentity?.trim();
      const store = await readStoreFile(filePath);
      let bestMatch: TaskFolderManifest | null = null;
      for (const project of Object.values(store.projects)) {
        const entryIdentity = project.workspaceIdentity?.trim();
        if (requestedIdentity) {
          if (entryIdentity !== requestedIdentity) continue;
        } else if (entryIdentity && entryIdentity !== project.workspacePath) {
          continue;
        }
        for (const manifest of Object.values(project.taskFolders)) {
          const matches =
            isPathInsideOrEqual(manifest.rootPath, named) ||
            isPathInsideOrEqual(manifest.realRootPath, named) ||
            isPathInsideOrEqual(manifest.rootPath, resolvedTarget) ||
            isPathInsideOrEqual(manifest.realRootPath, resolvedTarget);
          if (matches && (!bestMatch || manifest.rootPath.length > bestMatch.rootPath.length)) {
            bestMatch = manifest;
          }
        }
      }
      return bestMatch;
    },
    async putTaskFolder(manifest) {
      const realRootPath = await resolveRealOrNearestParent(manifest.rootPath);
      const projectKey = resolveTaskFolderProjectKey({ workspacePath: manifest.workspacePath, workspaceIdentity: manifest.workspaceIdentity });
      const validated = storedTaskFolderManifestSchema.parse({ ...manifest, projectKey, realRootPath });
      return mutateProject({ workspacePath: validated.workspacePath, workspaceIdentity: validated.workspaceIdentity }, (entry) => {
        // Compare under the file lock. Only an existing task can keep its own historical label.
        const prior = entry.taskFolders[validated.taskId];
        if (prior && prior.realRootPath !== validated.realRootPath) throw new TaskFolderStoreError("A task folder with this ID already exists.");
        if (!prior || prior.baseBranch !== validated.baseBranch) {
          taskFolderManifestSchema.shape.baseBranch.parse(validated.baseBranch);
        }
        entry.taskFolders[validated.taskId] = validated;
        return validated;
      });
    },
    async deleteTaskFolder(target, taskId) {
      const trimmedId = taskId.trim();
      return mutateProject(target, (entry) => {
        if (!(trimmedId in entry.taskFolders)) return false;
        delete entry.taskFolders[trimmedId];
        return true;
      });
    },
  };
}
