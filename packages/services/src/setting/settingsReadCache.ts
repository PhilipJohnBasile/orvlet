// The in-memory read cache of one setting service (specs/settings-structure.md, "Read cache").
// Entries are keyed by the identity of the files they were read from (one asynchronous `stat`
// each), so a change by any other process or editor is seen on the next read.
import { stat } from "node:fs/promises";
import {
  managedProfilePath,
  managedRequirementsFilePaths,
  managedSettingsCandidatePaths,
} from "@orvlet/shared/managed-policy-node";

function errorCodeOf(error: unknown): string | undefined {
  if (!error || typeof error !== "object" || !("code" in error)) return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" ? code : undefined;
}

/** The identity of one file, "missing" when it does not exist, undefined when it cannot be checked. */
export async function fileStamp(path: string): Promise<string | undefined> {
  try {
    const info = await stat(path, { bigint: true });
    return `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
  } catch (error) {
    const code = errorCodeOf(error);
    return code === "ENOENT" || code === "ENOTDIR" ? "missing" : undefined;
  }
}

/** One key for several files; undefined when any of them cannot be checked. */
export async function filesStamp(paths: readonly string[]): Promise<string | undefined> {
  const stamps = await Promise.all(paths.map(fileStamp));
  if (stamps.some((stamp) => stamp === undefined)) return undefined;
  return paths.map((path, index) => `${path}=${stamps[index]}`).join("|");
}

/**
 * The files the administrator policy layer is read from. Undefined on Windows, where policy can
 * also come from the registry, which has no file identity: the policy layer is then read every time.
 */
export function managedPolicySourcePaths(platform: NodeJS.Platform = process.platform): string[] | undefined {
  if (platform === "win32") return undefined;
  const profile = managedProfilePath();
  return [...(profile ? [profile] : []), ...managedSettingsCandidatePaths(), ...managedRequirementsFilePaths()];
}

interface CacheSlot<T> {
  entry?: { key: string; value: T };
}

export interface SettingsReadCache<UserFile, Policy> {
  /** The parsed user file, cached while `settingsFile` keeps its identity and `cacheable` accepts it. */
  readUserFile(
    settingsFile: string,
    read: () => Promise<UserFile>,
    cacheable: (value: UserFile) => boolean,
  ): Promise<UserFile>;
  /** The administrator policy, cached while every policy source keeps its identity. */
  readManagedPolicy(read: () => Promise<Policy>): Promise<Policy>;
  /** Drops every entry; a read that started before this call does not refill the cache. */
  invalidate(): void;
}

export function createSettingsReadCache<UserFile, Policy>(): SettingsReadCache<UserFile, Policy> {
  let generation = 0;
  const user: CacheSlot<UserFile> = {};
  const policy: CacheSlot<Policy> = {};

  async function memoize<T>(
    slot: CacheSlot<T>,
    key: string | undefined,
    read: () => Promise<T>,
    cacheable: (value: T) => boolean,
  ): Promise<T> {
    if (key !== undefined && slot.entry?.key === key) return structuredClone(slot.entry.value);
    const startedAt = generation;
    const value = await read();
    if (key !== undefined && startedAt === generation && cacheable(value)) {
      slot.entry = { key, value: structuredClone(value) };
    } else if (startedAt === generation) {
      slot.entry = undefined;
    }
    return value;
  }

  return {
    async readUserFile(settingsFile, read, cacheable) {
      const stamp = await fileStamp(settingsFile);
      return memoize(user, stamp === undefined ? undefined : `${settingsFile}|${stamp}`, read, cacheable);
    },
    async readManagedPolicy(read) {
      const paths = managedPolicySourcePaths();
      const key = paths ? await filesStamp(paths) : undefined;
      return memoize(policy, key, read, () => true);
    },
    invalidate() {
      generation += 1;
      user.entry = undefined;
      policy.entry = undefined;
    },
  };
}
