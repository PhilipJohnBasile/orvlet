/**
 * The install record of each managed engine (specs/managed-engine-installs-row-1631.md):
 * `<root>/<engine>/install.json`, the single current pointer. Written to a temporary file and
 * renamed, validated on every read; a record that does not parse is reported and left in place.
 */
import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, realpath, rename, rm } from "node:fs/promises";
import { ownedDirectory, regularFileIfPresent } from "./managedEngineOwnedPaths.js";
import { join, resolve } from "node:path";
import {
  managedEngineRecordSchema,
  type ManagedEngineId,
  type ManagedEngineRecord,
} from "@orvlet/shared/managed-engine-installs";

export type RecordRead =
  | { readonly kind: "missing" }
  | { readonly kind: "ok"; readonly record: ManagedEngineRecord }
  | { readonly kind: "damaged"; readonly reason: string };

export interface ManagedEngineStore {
  readonly root: string;
  engineDirectory(engine: ManagedEngineId): string;
  buildDirectory(engine: ManagedEngineId, revision: string): string;
  read(engine: ManagedEngineId): Promise<RecordRead>;
  write(record: ManagedEngineRecord): Promise<void>;
}

/** Folder names a build may use: the full commit, nothing else. */
const REVISION_PATTERN = /^(?:[0-9a-f]{40}|sha512-[0-9a-f]{128})$/u;

export function engineFolderName(engine: ManagedEngineId): string {
  return engine === "llama.cpp" ? "llama.cpp" : engine;
}

export function createManagedEngineStore(root: string): ManagedEngineStore {
  const engineDirectory = (engine: ManagedEngineId) => join(root, engineFolderName(engine));
  const buildDirectory = (engine: ManagedEngineId, revision: string) => {
    if (!REVISION_PATTERN.test(revision)) throw new Error("A build folder is named by its full commit.");
    return join(engineDirectory(engine), revision);
  };
  const recordPath = (engine: ManagedEngineId) => join(engineDirectory(engine), "install.json");
  return {
    root,
    engineDirectory,
    buildDirectory,
    async read(engine) {
      let text: string;
      try {
        const dir = engineDirectory(engine);
        if (await realpath(dir) !== resolve(dir)) return { kind: "damaged", reason: "The install directory has a linked ancestor." };
        const path = recordPath(engine);
        const info = await lstat(path);
        if (!info.isFile() || info.nlink !== 1 || info.size > 65_536) return { kind: "damaged", reason: "The install record is linked or has an invalid file type or size." };
        const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
        try {
          text = await file.readFile("utf8");
        } finally {
          await file.close();
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return { kind: "missing" };
        return { kind: "damaged", reason: error instanceof Error ? error.message : String(error) };
      }
      try {
        const parsed = managedEngineRecordSchema.safeParse(JSON.parse(text));
        if (!parsed.success || parsed.data.engine !== engine) {
          return { kind: "damaged", reason: "The install record does not have the expected shape." };
        }
        return { kind: "ok", record: parsed.data };
      } catch {
        return { kind: "damaged", reason: "The install record is not valid JSON." };
      }
    },
    async write(record) {
      const valid = managedEngineRecordSchema.parse(record);
      const directory = engineDirectory(valid.engine);
      await ownedDirectory(directory);
      await regularFileIfPresent(recordPath(valid.engine));
      const temporary = join(directory, `.install.${randomBytes(6).toString("hex")}.tmp`);
      try {
        const file = await open(temporary, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
        try {
          await file.writeFile(`${JSON.stringify(valid, null, 2)}\n`);
          await file.sync();
        } finally {
          await file.close();
        }
        await rename(temporary, recordPath(valid.engine));
      } catch (error) {
        await rm(temporary, { force: true });
        throw error;
      }
    },
  };
}
