import { createHash } from "node:crypto";
import { lstat, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { EMBEDDED_BROWSER_PARTITION } from "./embeddedBrowserPartition.js";

/**
 * Per-task embedded browser profiles (specs/browser-use.md, "Browser profiles (per task)").
 * Main owns partition naming, the shared-profile decision, session preparation and cleanup.
 */

export const TASK_BROWSER_PARTITION_PREFIX = "persist:orvlet-browser-task-";
const TASK_ID_PATTERN = /^[a-z0-9_-]{1,100}$/u;
const TASK_PARTITION_PATTERN = /^persist:orvlet-browser-task-(?:[a-z0-9_-]{1,100})$/u;
const RELEASE_RECORD_FILE = "browser-task-profiles.json";
const PARTITIONS_DIR = "Partitions";

/** `persist:orvlet-browser-task-<id>`; ids outside `[a-z0-9_-]{1,100}` are replaced by a hash. */
export function taskBrowserPartition(taskId: string): string {
  const id = TASK_ID_PATTERN.test(taskId)
    ? taskId
    : `h-${createHash("sha256").update(taskId).digest("hex").slice(0, 40)}`;
  return `${TASK_BROWSER_PARTITION_PREFIX}${id}`;
}

export function isTaskBrowserPartition(partition: unknown): partition is string {
  return typeof partition === "string" && TASK_PARTITION_PATTERN.test(partition);
}

/** The only partitions an embedded browser guest may use. */
export function isAllowedEmbeddedBrowserPartition(partition: unknown): boolean {
  return partition === EMBEDDED_BROWSER_PARTITION || isTaskBrowserPartition(partition);
}

/** Folder name Electron uses under `<sessionData>/Partitions` for a persistent partition. */
export function partitionFolderName(partition: string): string {
  return partition.slice("persist:".length);
}

export function resolveAgentTabPartition(input: {
  taskId: string;
  projectKey: string;
  origin: "agent" | "user";
  sharedProfileProjects: ReadonlySet<string>;
}): string {
  if (input.origin === "user") return EMBEDDED_BROWSER_PARTITION;
  if (input.sharedProfileProjects.has(input.projectKey.trim())) return EMBEDDED_BROWSER_PARTITION;
  return taskBrowserPartition(input.taskId);
}

interface ReleaseRecordEntry {
  taskId: string;
  partition: string;
  releasedAt: number;
}

interface ReleaseRecord {
  version: 1;
  released: ReleaseRecordEntry[];
}

export interface ReleasedBrowserProfile {
  taskId: string;
  directory: string;
  bytes: number;
  fileCount: number;
}

export interface BrowserProfileSessionLike {
  clearCache(): Promise<void>;
  clearStorageData(options?: unknown): Promise<void>;
}

interface Logger {
  info: (...args: unknown[]) => void;
  warn: (...args: unknown[]) => void;
}

export function parseReleaseRecord(raw: string): ReleaseRecord {
  try {
    const parsed = JSON.parse(raw) as { released?: unknown };
    const released = Array.isArray(parsed.released)
      ? parsed.released.flatMap((entry): ReleaseRecordEntry[] => {
          const value = entry as Partial<ReleaseRecordEntry>;
          return typeof value.taskId === "string" &&
            isTaskBrowserPartition(value.partition) &&
            typeof value.releasedAt === "number"
            ? [{ taskId: value.taskId, partition: value.partition, releasedAt: value.releasedAt }]
            : [];
        })
      : [];
    return { version: 1, released };
  } catch {
    return { version: 1, released: [] };
  }
}

async function measure(directory: string): Promise<{ bytes: number; fileCount: number }> {
  let bytes = 0;
  let fileCount = 0;
  const walk = async (path: string): Promise<void> => {
    const entries = await readdir(path, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const child = join(path, entry.name);
      if (entry.isDirectory()) await walk(child);
      else if (entry.isFile()) {
        const info = await lstat(child).catch(() => null);
        bytes += info?.size ?? 0;
        fileCount += 1;
      }
    }
  };
  await walk(directory);
  return { bytes, fileCount };
}

export class BrowserTaskProfiles {
  private sharedProjects = new Set<string>();
  private readonly preparedPartitions = new Set<string>();
  private recordWrite: Promise<void> = Promise.resolve();

  constructor(
    private readonly deps: {
      sessionDataPath: string;
      fromPartition: (partition: string) => BrowserProfileSessionLike;
      /** Installs permission, protocol and network policy on a task partition's session. */
      prepareSession?: (partition: string) => void;
      logger: Logger;
    },
  ) {}

  setSharedProfileProjects(projects: readonly string[] | undefined): void {
    this.sharedProjects = new Set(
      (projects ?? []).map((project) => project.trim()).filter((project) => project.length > 0),
    );
  }

  sharedProfileProjects(): string[] {
    return [...this.sharedProjects];
  }

  isSharedProfileProject(projectKey: string): boolean {
    return this.sharedProjects.has(projectKey.trim());
  }

  partitionForTab(
    owner: { sessionId: string; workspaceKey: string },
    origin: "agent" | "user",
  ): string {
    return resolveAgentTabPartition({
      taskId: owner.sessionId,
      projectKey: owner.workspaceKey,
      origin,
      sharedProfileProjects: this.sharedProjects,
    });
  }

  /** Prepares a task partition's session once, before its first guest attaches. */
  preparePartition(partition: string): boolean {
    if (partition === EMBEDDED_BROWSER_PARTITION) return true;
    if (!isTaskBrowserPartition(partition)) return false;
    if (!this.preparedPartitions.has(partition)) {
      this.deps.prepareSession?.(partition);
      this.preparedPartitions.add(partition);
    }
    return true;
  }

  isLoaded(partition: string): boolean {
    return this.preparedPartitions.has(partition);
  }

  private get recordPath(): string {
    return join(this.deps.sessionDataPath, RELEASE_RECORD_FILE);
  }

  private partitionDirectory(partition: string): string {
    return join(this.deps.sessionDataPath, PARTITIONS_DIR, partitionFolderName(partition));
  }

  private async readRecord(): Promise<ReleaseRecord> {
    const raw = await readFile(this.recordPath, "utf8").catch(() => "");
    return raw ? parseReleaseRecord(raw) : { version: 1, released: [] };
  }

  private updateRecord(change: (record: ReleaseRecord) => ReleaseRecord): Promise<void> {
    const next = this.recordWrite.then(async () => {
      const record = change(await this.readRecord());
      const temporary = `${this.recordPath}.${process.pid}.tmp`;
      await mkdir(dirname(this.recordPath), { recursive: true });
      await writeFile(temporary, `${JSON.stringify(record, null, 2)}\n`, "utf8");
      await rename(temporary, this.recordPath);
    });
    this.recordWrite = next.catch(() => undefined);
    return next;
  }

  /**
   * Clears every kind of storage of the tasks' partitions now and records their folders for
   * removal. A task that never used a private profile has no folder and is skipped.
   */
  async release(taskIds: readonly string[]): Promise<void> {
    const released: ReleaseRecordEntry[] = [];
    for (const taskId of new Set(taskIds)) {
      const partition = taskBrowserPartition(taskId);
      const directory = this.partitionDirectory(partition);
      const exists = await lstat(directory).then(
        (info) => info.isDirectory(),
        () => false,
      );
      if (!exists && !this.preparedPartitions.has(partition)) continue;
      try {
        const session = this.deps.fromPartition(partition);
        await session.clearStorageData();
        await session.clearCache();
      } catch (error) {
        this.deps.logger.warn("[browser-profiles] clearing a task browser profile failed", {
          error: error instanceof Error ? error.name : "unknown",
        });
      }
      released.push({ taskId, partition, releasedAt: Date.now() });
    }
    if (released.length === 0) return;
    await this.updateRecord((record) => {
      const known = new Set(record.released.map((entry) => entry.partition));
      return {
        version: 1,
        released: [...record.released, ...released.filter((entry) => !known.has(entry.partition))],
      };
    });
    this.deps.logger.info("[browser-profiles] released task browser profiles", {
      count: released.length,
    });
  }

  /** Deletes released folders; runs at startup before any window can load a partition. */
  async removeReleasedAtStartup(): Promise<number> {
    const record = await this.readRecord();
    if (record.released.length === 0) return 0;
    let removed = 0;
    const kept: ReleaseRecordEntry[] = [];
    for (const entry of record.released) {
      if (this.preparedPartitions.has(entry.partition)) {
        kept.push(entry);
        continue;
      }
      try {
        await rm(this.partitionDirectory(entry.partition), { recursive: true, force: true });
        removed += 1;
      } catch {
        kept.push(entry);
      }
    }
    await this.updateRecord(() => ({ version: 1, released: kept }));
    return removed;
  }

  async listReleased(): Promise<ReleasedBrowserProfile[]> {
    const record = await this.readRecord();
    const result: ReleasedBrowserProfile[] = [];
    for (const entry of record.released) {
      const directory = this.partitionDirectory(entry.partition);
      const exists = await lstat(directory).then(
        (info) => info.isDirectory() && !info.isSymbolicLink(),
        () => false,
      );
      if (!exists) continue;
      result.push({ taskId: entry.taskId, directory, ...(await measure(directory)) });
    }
    return result;
  }

  /** Storage cleanup removal: only a recorded, unloaded task partition folder is deleted. */
  async removeReleased(directory: string): Promise<{ removed: boolean; message: string }> {
    const record = await this.readRecord();
    const entry = record.released.find(
      (candidate) => this.partitionDirectory(candidate.partition) === directory,
    );
    if (!entry) return { removed: false, message: "The folder is not a released task profile." };
    if (this.preparedPartitions.has(entry.partition)) {
      return { removed: false, message: "The profile is in use until Orvlet restarts." };
    }
    const info = await lstat(directory).catch(() => null);
    if (info && (!info.isDirectory() || info.isSymbolicLink())) {
      return { removed: false, message: "The path is not a profile folder." };
    }
    await rm(directory, { recursive: true, force: true });
    await this.updateRecord((current) => ({
      version: 1,
      released: current.released.filter((candidate) => candidate.partition !== entry.partition),
    }));
    return { removed: true, message: "Removed." };
  }

  /** "Clear all browser data" also clears every per-task profile that exists. */
  async clearAllTaskProfiles(): Promise<void> {
    const partitionsRoot = join(this.deps.sessionDataPath, PARTITIONS_DIR);
    const names = await readdir(partitionsRoot).catch(() => [] as string[]);
    const partitions = new Set(this.preparedPartitions);
    for (const name of names) {
      const partition = `persist:${name}`;
      if (isTaskBrowserPartition(partition)) partitions.add(partition);
    }
    for (const partition of partitions) {
      try {
        const session = this.deps.fromPartition(partition);
        await session.clearStorageData();
        await session.clearCache();
      } catch {
        this.deps.logger.warn("[browser-profiles] clearing a task browser profile failed");
      }
    }
  }
}

let current: BrowserTaskProfiles | null = null;

/** Main registers its single instance at startup; window code reads it without extra wiring. */
export function setBrowserTaskProfiles(profiles: BrowserTaskProfiles | null): void {
  current = profiles;
}

export function getBrowserTaskProfiles(): BrowserTaskProfiles | null {
  return current;
}
