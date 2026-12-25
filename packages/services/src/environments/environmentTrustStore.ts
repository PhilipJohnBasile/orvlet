// Host-owned trust and preference records for project environments
// (specs/project-environments.md, "Trust and enablement").
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  atomicWritePrivateTextFile,
  backupCorruptFile,
  withFileLock,
} from "@orvlet/shared/node";
import { z } from "zod";
import { getOrvletDataRootDir } from "#src/paths.js";

const recordSchema = z.strictObject({
  workspaceKey: z.string().min(1),
  trustedContentHash: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional(),
  trustedAt: z.number().int().nonnegative().optional(),
  autoVerify: z.boolean().optional(),
});

const storeSchema = z.strictObject({
  schemaVersion: z.literal(1),
  records: z.array(recordSchema),
});

export type ProjectEnvironmentRecord = z.infer<typeof recordSchema>;

export interface ProjectEnvironmentRecordStore {
  get(workspaceKey: string): Promise<ProjectEnvironmentRecord | null>;
  update(
    workspaceKey: string,
    change: (current: ProjectEnvironmentRecord) => ProjectEnvironmentRecord,
  ): Promise<ProjectEnvironmentRecord>;
}

export function getDefaultProjectEnvironmentStorePath(): string {
  return join(getOrvletDataRootDir(), "security", "project-environments-v1.json");
}

function isMissingFileError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "ENOENT"
  );
}

/** File-backed store; a corrupt file is backed up and read as empty (nothing trusted). */
export function createProjectEnvironmentRecordStore(
  filePath: string = getDefaultProjectEnvironmentStorePath(),
  onCorrupt?: (backupPath: string | null, error: unknown) => void,
): ProjectEnvironmentRecordStore {
  async function readRecords(): Promise<ProjectEnvironmentRecord[]> {
    let content: string;
    try {
      content = await readFile(filePath, "utf8");
    } catch (error) {
      if (isMissingFileError(error)) return [];
      throw error;
    }
    try {
      return storeSchema.parse(JSON.parse(content)).records;
    } catch (error) {
      const backupPath = await backupCorruptFile(filePath).catch(() => null);
      onCorrupt?.(backupPath, error);
      return [];
    }
  }

  return {
    async get(workspaceKey) {
      return (await readRecords()).find((record) => record.workspaceKey === workspaceKey) ?? null;
    },
    async update(workspaceKey, change) {
      return withFileLock(filePath, async () => {
        const records = await readRecords();
        const index = records.findIndex((record) => record.workspaceKey === workspaceKey);
        const current = index >= 0 ? records[index]! : { workspaceKey };
        const next = recordSchema.parse({ ...change({ ...current }), workspaceKey });
        const isEmpty =
          next.trustedContentHash === undefined && next.autoVerify === undefined;
        if (index >= 0) {
          if (isEmpty) records.splice(index, 1);
          else records[index] = next;
        } else if (!isEmpty) {
          records.push(next);
        }
        await atomicWritePrivateTextFile(
          filePath,
          `${JSON.stringify({ schemaVersion: 1, records }, null, 2)}\n`,
        );
        return next;
      });
    },
  };
}

/** In-memory store for tests. */
export function createMemoryProjectEnvironmentRecordStore(): ProjectEnvironmentRecordStore {
  const records = new Map<string, ProjectEnvironmentRecord>();
  return {
    async get(workspaceKey) {
      const record = records.get(workspaceKey);
      return record ? { ...record } : null;
    },
    async update(workspaceKey, change) {
      const next = { ...change({ ...(records.get(workspaceKey) ?? { workspaceKey }) }), workspaceKey };
      records.set(workspaceKey, next);
      return { ...next };
    },
  };
}
