// Private, atomic Host storage for migration pipeline state.
import { mkdir, readFile, readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { atomicWritePrivateTextFile, withFileLock } from "@orvlet/shared/node";
import {
  migrationPipelineRecordSchema,
  type MultiRepositoryMigrationPipelineRecord,
} from "./multiRepositoryMigrationPipelineTypes.js";
import { getOrvletDataRootDir } from "#src/paths.js";

export interface MultiRepositoryMigrationPipelineStore {
  create(record: MultiRepositoryMigrationPipelineRecord): Promise<void>;
  get(id: string): Promise<MultiRepositoryMigrationPipelineRecord | null>;
  list(): Promise<MultiRepositoryMigrationPipelineRecord[]>;
  update(
    id: string,
    change: (record: MultiRepositoryMigrationPipelineRecord) => MultiRepositoryMigrationPipelineRecord,
  ): Promise<MultiRepositoryMigrationPipelineRecord | null>;
  claimRunner(id: string, ownerId: string, leaseMs: number): Promise<number | null>;
  renewRunner(id: string, ownerId: string, generation: number, leaseMs: number): Promise<boolean>;
  releaseRunner(id: string, ownerId: string, generation: number): Promise<void>;
  updateOwned(
    id: string,
    ownerId: string,
    generation: number,
    change: (record: MultiRepositoryMigrationPipelineRecord) => MultiRepositoryMigrationPipelineRecord,
  ): Promise<MultiRepositoryMigrationPipelineRecord | null>;
}

export interface MultiRepositoryMigrationPipelineStoreOptions {
  dataRoot?: () => string;
  now?: () => number;
}

function recordsDirectory(dataRoot: string): string {
  return join(dataRoot, "migration-pipelines", "v1");
}

function recordPath(dataRoot: string, id: string): string {
  if (!/^[0-9a-f-]{36}$/iu.test(id)) throw new Error("Migration pipeline identifier is invalid.");
  return join(recordsDirectory(dataRoot), `${id}.json`);
}

function parseRecord(text: string): MultiRepositoryMigrationPipelineRecord {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (error) {
    throw new Error("Migration pipeline data is invalid; the original file was preserved.", { cause: error });
  }
  const parsed = migrationPipelineRecordSchema.safeParse(json);
  if (!parsed.success) throw new Error("Migration pipeline data has an unsupported or invalid format; the original file was preserved.");
  return parsed.data;
}

async function readRecord(path: string): Promise<MultiRepositoryMigrationPipelineRecord | null> {
  try {
    return parseRecord(await readFile(path, "utf8"));
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") return null;
    throw error;
  }
}

async function writeRecord(path: string, record: MultiRepositoryMigrationPipelineRecord): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await atomicWritePrivateTextFile(path, `${JSON.stringify(migrationPipelineRecordSchema.parse(record), null, 2)}\n`);
}

export function createMultiRepositoryMigrationPipelineStore(
  options: MultiRepositoryMigrationPipelineStoreOptions = {},
): MultiRepositoryMigrationPipelineStore {
  const dataRoot = options.dataRoot ?? getOrvletDataRootDir;
  const now = options.now ?? Date.now;

  return {
    async create(record) {
      const path = recordPath(dataRoot(), record.id);
      await withFileLock(path, async () => {
        if (await readRecord(path)) throw new Error("Migration pipeline identifier already exists.");
        await writeRecord(path, record);
      });
    },

    async get(id) {
      return await readRecord(recordPath(dataRoot(), id));
    },

    async list() {
      const directory = recordsDirectory(dataRoot());
      const entries = await readdir(directory, { withFileTypes: true }).catch((error: unknown) => {
        if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") return [];
        throw error;
      });
      const records = await Promise.all(entries
        .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
        .map(async (entry) => await readRecord(join(directory, entry.name))));
      return records.filter((record): record is MultiRepositoryMigrationPipelineRecord => record !== null)
        .sort((left, right) => right.createdAt - left.createdAt);
    },

    async update(id, change) {
      const path = recordPath(dataRoot(), id);
      return await withFileLock(path, async () => {
        const record = await readRecord(path);
        if (!record) return null;
        const next = migrationPipelineRecordSchema.parse({ ...change(record), updatedAt: now(), revision: record.revision + 1 });
        await writeRecord(path, next);
        return next;
      });
    },

    async claimRunner(id, ownerId, leaseMs) {
      const path = recordPath(dataRoot(), id);
      return await withFileLock(path, async () => {
        const record = await readRecord(path);
        if (!record || record.status !== "running" || record.stopRequested) return null;
        if (record.runnerLease && record.runnerLease.expiresAt > now() && record.runnerLease.ownerId !== ownerId) return null;
        const generation = (record.runnerLease?.generation ?? 0) + 1;
        await writeRecord(path, migrationPipelineRecordSchema.parse({
          ...record,
          runnerLease: { ownerId, generation, expiresAt: now() + leaseMs },
          updatedAt: now(),
          revision: record.revision + 1,
        }));
        return generation;
      });
    },

    async renewRunner(id, ownerId, generation, leaseMs) {
      const path = recordPath(dataRoot(), id);
      return await withFileLock(path, async () => {
        const record = await readRecord(path);
        if (!record || record.status !== "running" || record.stopRequested
          || record.runnerLease?.ownerId !== ownerId || record.runnerLease.generation !== generation
          || record.runnerLease.expiresAt <= now()) return false;
        await writeRecord(path, migrationPipelineRecordSchema.parse({
          ...record,
          runnerLease: { ...record.runnerLease, expiresAt: now() + leaseMs },
          updatedAt: now(),
          revision: record.revision + 1,
        }));
        return true;
      });
    },

    async releaseRunner(id, ownerId, generation) {
      const path = recordPath(dataRoot(), id);
      await withFileLock(path, async () => {
        const record = await readRecord(path);
        if (!record || record.runnerLease?.ownerId !== ownerId || record.runnerLease.generation !== generation) return;
        const { runnerLease: _runnerLease, ...released } = record;
        await writeRecord(path, migrationPipelineRecordSchema.parse({
          ...released,
          updatedAt: now(),
          revision: record.revision + 1,
        }));
      });
    },

    async updateOwned(id, ownerId, generation, change) {
      const path = recordPath(dataRoot(), id);
      return await withFileLock(path, async () => {
        const record = await readRecord(path);
        if (!record || record.runnerLease?.ownerId !== ownerId || record.runnerLease.generation !== generation
          || record.runnerLease.expiresAt <= now()) return null;
        const changed = change(record);
        const nextRecord = changed.status === "running"
          ? changed
          : (({ runnerLease: _runnerLease, ...withoutLease }) => withoutLease)(changed);
        const next = migrationPipelineRecordSchema.parse({
          ...nextRecord,
          updatedAt: now(),
          revision: record.revision + 1,
        });
        await writeRecord(path, next);
        return next;
      });
    },
  };
}
