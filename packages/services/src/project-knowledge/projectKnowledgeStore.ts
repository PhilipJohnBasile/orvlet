// Host-owned pin list per project (specs/project-knowledge.md, "Pinned knowledge"). An unreadable
// file is never overwritten: reads report the error and updates are refused until it is fixed.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { atomicWritePrivateTextFile, withFileLock } from "@orvlet/shared/node";
import { PROJECT_KNOWLEDGE_MAX_PINS } from "@orvlet/shared";
import { z } from "zod";
import { getOrvletDataRootDir } from "#src/paths.js";

const recordSchema = z.strictObject({
  workspaceKey: z.string().min(1),
  pinnedPaths: z.array(z.string().min(1)).max(PROJECT_KNOWLEDGE_MAX_PINS),
});
const storeSchema = z.strictObject({
  schemaVersion: z.literal(1),
  projects: z.array(recordSchema),
});
type StoreRecord = z.infer<typeof recordSchema>;

export class ProjectKnowledgeStoreError extends Error {}

export interface ProjectKnowledgeStore {
  readonly filePath: string;
  /** Throws ProjectKnowledgeStoreError when the file exists but cannot be used. */
  getPins(workspaceKey: string): Promise<string[]>;
  setPins(workspaceKey: string, pinnedPaths: string[]): Promise<string[]>;
}

export function getDefaultProjectKnowledgeStorePath(): string {
  return join(getOrvletDataRootDir(), "project-knowledge-v1.json");
}

export function createProjectKnowledgeStore(
  filePath: string = getDefaultProjectKnowledgeStorePath(),
): ProjectKnowledgeStore {
  async function readRecords(): Promise<StoreRecord[]> {
    let content: string;
    try {
      content = await readFile(filePath, "utf8");
    } catch (error) {
      if ((error as { code?: unknown })?.code === "ENOENT") return [];
      throw new ProjectKnowledgeStoreError(
        `The pinned knowledge file ${filePath} could not be read: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    try {
      return storeSchema.parse(JSON.parse(content)).projects;
    } catch {
      throw new ProjectKnowledgeStoreError(
        `The pinned knowledge file ${filePath} is not valid. Fix or remove it to change pins.`,
      );
    }
  }

  return {
    filePath,
    async getPins(workspaceKey) {
      return (await readRecords()).find((record) => record.workspaceKey === workspaceKey)?.pinnedPaths ?? [];
    },
    async setPins(workspaceKey, pinnedPaths) {
      return withFileLock(filePath, async () => {
        const records = (await readRecords()).filter((record) => record.workspaceKey !== workspaceKey);
        if (pinnedPaths.length > 0) records.push(recordSchema.parse({ workspaceKey, pinnedPaths }));
        await atomicWritePrivateTextFile(
          filePath,
          `${JSON.stringify({ schemaVersion: 1, projects: records }, null, 2)}\n`,
        );
        return [...pinnedPaths];
      });
    },
  };
}
