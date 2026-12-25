import { randomUUID } from "node:crypto";
import { registerAdmittedSettingsWriter, type SettingsWriteAdmission } from "./settingWriteAdmission.js";
export { updateSettingsWithAdmission, type SettingsWriteAdmission } from "./settingWriteAdmission.js";
import { access, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { homedir } from "node:os";
import type { AppSettings, AppSettingsPatch } from "@orvlet/shared";
import {
  appSettingsPatchSchema,
  appSettingsSchema,
  formatLogPrefix,
} from "@orvlet/shared";
import type { ISettingService, SettingsFileStatus } from "./setting.js";
import { createMtpPresetWinnerOperations, createTopologyPresetWinnerOperations } from "./mtpPresetWinner.js";
import { normalizeSettingsPatch } from "#src/setting/normalizeSettingsPatch.js";
import { copyDataDirectory, getDataBaseDir } from "../paths.js";
import { isEffectiveDevelopmentNodeEnv } from "../runtime-tools/nodeEnv.js";
import { maybeThrowInjectedFsFault } from "../fs/fsFaultInjection.js";
import { atomicWriteText } from "../fs/atomicFileUtils.js";
import { acquireFileLock } from "@orvlet/shared/node";
import { withSettingsWriteQueueTimeout } from "./settingsWriteQueue.js";
import { createSettingsReadCache, type SettingsReadCache } from "./settingsReadCache.js";
import { readUserSettingsFile, type UserSettingsFileRead } from "./settingsUserFile.js";
import {
  toSettingsFileStatus,
  UnreadableSettingsFileError,
  withPreservedEntries,
} from "./settingFilePersistence.js";
import {
  loadManagedPolicySettings,
  resolveManagedPolicyFilePath,
  applyManagedPolicy,
  applyManagedDefaults,
  stripManagedKeysFromPatch,
} from "./managedPolicy.js";

export { UnreadableSettingsFileError };

const MAX_RECENT_PROJECTS = 10;
const DEFAULT_PROJECT_NAME = "OrvletProject";

const log = (...args: unknown[]) =>
  console.log(formatLogPrefix("settingService", process.pid), ...args);
const debugLog = (...args: unknown[]) => {
  if (!isEffectiveDevelopmentNodeEnv()) {
    return;
  }
  console.debug(formatLogPrefix("settingService", process.pid), ...args);
};

function resolveUserHomeDir() {
  const envHome = process.env.ORVLET_DESKTOP_HOME_DIR?.trim() || process.env.HOME?.trim();
  return envHome && envHome.length > 0 ? envHome : homedir();
}

function getSettingsDir() {
  return join(resolveUserHomeDir(), ".orvlet", "v2");
}

function getSettingsFile() {
  return join(getSettingsDir(), "setting.json");
}

interface ReadSettingsResult {
  settings: AppSettings;
  needsMigrationPersist: boolean;
  preserved: Record<string, unknown>;
  /** Keys whose value is an administrator default because the user has not chosen one. */
  defaultedKeys?: string[];
  unreadable?: { backupPath: string | undefined };
}

type ManagedPolicy = Awaited<ReturnType<typeof loadManagedPolicySettings>>;

function applyManagedLayers(
  base: AppSettings,
  storedKeys: ReadonlySet<string>,
  managed: ManagedPolicy,
): { settings: AppSettings; defaultedKeys: string[] } {
  const withDefaults = applyManagedDefaults(base, managed.defaults, storedKeys);
  return {
    settings: applyManagedPolicy(withDefaults.settings, managed.policy).settings,
    defaultedKeys: withDefaults.defaultedKeys.filter((key) => !(key in managed.policy)),
  };
}

function withoutDefaultedKeys<T extends object>(settings: T, defaultedKeys: readonly string[] | undefined, keep: ReadonlySet<string> = new Set()): T {
  if (!defaultedKeys?.length) return settings;
  const copy = { ...settings } as Record<string, unknown>;
  for (const key of defaultedKeys) if (!keep.has(key)) delete copy[key];
  return copy as T;
}

const readUserFile = () => readUserSettingsFile(getSettingsFile(), log, debugLog);

type SettingsReadCacheInstance = SettingsReadCache<UserSettingsFileRead, ManagedPolicy>;

/**
 * Reads the settings with administrator policy layered on. With a cache, unchanged files are not
 * read again (specs/settings-structure.md, "Read cache"); read-modify-write paths pass none.
 */
async function readSettingsWithMeta(cache?: SettingsReadCacheInstance): Promise<ReadSettingsResult> {
  const user = cache
    ? await cache.readUserFile(getSettingsFile(), readUserFile, (value) => !value.unreadable)
    : await readUserFile();
  const managed = cache
    ? await cache.readManagedPolicy(() => loadManagedPolicySettings())
    : await loadManagedPolicySettings();
  const { settings, defaultedKeys } = applyManagedLayers(user.base, new Set(user.storedKeys), managed);
  return {
    settings,
    defaultedKeys,
    needsMigrationPersist: user.needsMigrationPersist,
    preserved: user.preserved,
    ...(user.unreadable ? { unreadable: user.unreadable } : {}),
  };
}

async function readWritableSettings(): Promise<ReadSettingsResult> {
  const result = await readSettingsWithMeta();
  if (result.unreadable) {
    throw new UnreadableSettingsFileError(getSettingsFile(), result.unreadable.backupPath);
  }
  return result;
}

async function writeSettingsFile(
  settings: Record<string, unknown>,
  shouldCommit: () => boolean = () => true,
  runExclusiveCommit: (commit: () => Promise<void>) => Promise<void> = (commit) => commit(),
  enterCommitPhase: () => void = () => undefined,
  verifyCommit?: () => Promise<boolean>,
): Promise<void> {
  const settingsDir = getSettingsDir();
  const settingsFile = getSettingsFile();
  log("writing settings to:", settingsFile, "keys:", Object.keys(settings).length);
  maybeThrowInjectedFsFault({ operation: "mkdir", path: settingsDir });
  await mkdir(settingsDir, { recursive: true });
  if (!shouldCommit()) return;
  maybeThrowInjectedFsFault({ operation: "writeFile", path: settingsFile });
  await atomicWriteText(settingsFile, JSON.stringify(settings, null, 2), {
    useFileLock: false,
    beforeRename: () => {
      if (!shouldCommit()) {
        throw new Error("stale settings write skipped before atomic rename");
      }
      enterCommitPhase();
    },
    beforeRenameAttempt: async () => {
      if (!shouldCommit()) throw new Error("stale settings write skipped before atomic rename");
      if (verifyCommit && !await verifyCommit()) throw new Error("Settings write readiness changed before atomic rename.");
      if (!shouldCommit()) throw new Error("stale settings write skipped before atomic rename");
    },
    runRename: runExclusiveCommit,
  });
  log("write done");
}

const SETTINGS_LOCK_RETRY_DELAYS_MS = [25, 50, 100, 200, 400] as const;
const SETTINGS_LOCK_OWNERLESS_GRACE_MS = 100;
const SETTINGS_LOCK_MAX_WAIT_MS = 8_000;

async function withSettingsFileLock<T>(run: () => Promise<T>): Promise<T> {
  const settingsDir = getSettingsDir();
  maybeThrowInjectedFsFault({ operation: "mkdir", path: settingsDir });
  await mkdir(settingsDir, { recursive: true });
  const release = await acquireFileLock(
    getSettingsFile(),
    SETTINGS_LOCK_RETRY_DELAYS_MS,
    SETTINGS_LOCK_OWNERLESS_GRACE_MS,
    SETTINGS_LOCK_MAX_WAIT_MS,
  );
  try {
    return await run();
  } finally {
    await release();
  }
}

export function createSettingService(): ISettingService {
  // Private to this instance (specs/settings-structure.md, "Read cache"); dropped around every own write.
  const readCache: SettingsReadCacheInstance = createSettingsReadCache();
  const writeSettings = async (...args: Parameters<typeof writeSettingsFile>): Promise<void> => {
    readCache.invalidate();
    try {
      await writeSettingsFile(...args);
    } finally {
      readCache.invalidate();
    }
  };
  let updateQueue = Promise.resolve();
  let commitQueue = Promise.resolve();
  let writeQueueGeneration = 0;

  const runSettingsCommit = async (commit: () => Promise<void>) => {
    const queued = commitQueue.then(commit, commit);
    commitQueue = queued.catch(() => {});
    await queued;
  };

  const enqueueSettingsWrite = async (
    runUpdate: (shouldCommit: () => boolean, enterCommitPhase: () => void) => Promise<void>,
  ) => {
    const runCurrentUpdate = () => {
      const currentGeneration = ++writeQueueGeneration;
      const shouldCommit = () => currentGeneration === writeQueueGeneration;
      return withSettingsWriteQueueTimeout(
        (enterCommitPhase) => runUpdate(shouldCommit, enterCommitPhase),
        () => {
          if (writeQueueGeneration === currentGeneration) {
            writeQueueGeneration += 1;
          }
        },
      );
    };
    const queued = updateQueue.then(
      () => runCurrentUpdate(),
      () => runCurrentUpdate(),
    );
    updateQueue = queued.catch(() => {});
    await queued;
  };

  const presetPersistence = {
    enqueue: enqueueSettingsWrite,
    lock: withSettingsFileLock,
    read: readWritableSettings,
    managedPresets: async () => (await loadManagedPolicySettings()).managedKeys.includes("orvletEnginePresets"),
    write: async (settings: AppSettings, preserved: Record<string, unknown>, shouldCommit: () => boolean, enterCommit: () => void) => {
      const { defaultedKeys } = await readSettingsWithMeta();
      await writeSettings(
        withPreservedEntries(
          withoutDefaultedKeys(settings, defaultedKeys, new Set(["orvletEnginePresets"])),
          preserved,
          new Set(["orvletEnginePresets"]),
        ),
        shouldCommit, runSettingsCommit, enterCommit,
      );
    },
  };
  const mtpWinner = createMtpPresetWinnerOperations(presetPersistence);
  const topologyWinner = createTopologyPresetWinnerOperations(presetPersistence);
  const updateSettings = async (patch: AppSettingsPatch, admission?: SettingsWriteAdmission): Promise<void> => {
    if (admission && !admission.current()) throw new Error("The settings operation was cancelled.");
    const managed = await loadManagedPolicySettings();
    const sanitizedPatch = stripManagedKeysFromPatch(patch, managed.managedKeys);

    if (admission && Object.keys(patch).some((key) => !(key in sanitizedPatch))) throw new Error("The selected speech settings are managed by policy.");
    const runUpdate = async (queueCurrent: () => boolean, enterCommitPhase: () => void) => {
      const shouldCommit = () => queueCurrent() && (!admission || admission.current());
      if (!shouldCommit()) throw new Error("The settings operation was cancelled.");
      const validatedPatch = appSettingsPatchSchema.parse(normalizeSettingsPatch(sanitizedPatch));
      const { settings: current, preserved, defaultedKeys } = await readWritableSettings();
      if (admission?.accepts && !admission.accepts(current)) throw new Error("The voice selection changed while setup was pending.");
      if (validatedPatch.workspaceLookaside) {
        const grants = { ...current.workspaceLookaside };
        for (const [identity, grant] of Object.entries(validatedPatch.workspaceLookaside)) {
          if (identity.startsWith("remote:")) throw new Error("Lookaside is available only for local workspaces.");
          if ((grants[identity]?.consentEpoch ?? "") !== grant.consentEpoch) {
            throw new Error("The workspace approval changed. Reload settings before saving.");
          }
          grants[identity] = { ...grant, consentEpoch: randomUUID() };
        }
        validatedPatch.workspaceLookaside = grants;
      }
      if (validatedPatch.orvletEngineHybridAcceleration) {
        const prev = current.orvletEngineHybridAcceleration;
        validatedPatch.orvletEngineHybridAcceleration = {
          mode: prev?.mode === "off" ? "off" : "auto",
          fp8ValueIsland: typeof prev?.fp8ValueIsland === "boolean" ? prev.fp8ValueIsland : true,
          qkScratchpadCoalescing:
            typeof prev?.qkScratchpadCoalescing === "boolean" ? prev.qkScratchpadCoalescing : true,
          splitDecodeGpuKeepAlive:
            typeof prev?.splitDecodeGpuKeepAlive === "boolean" ? prev.splitDecodeGpuKeepAlive : true,
          ...validatedPatch.orvletEngineHybridAcceleration,
        };
      }
      const merged = appSettingsSchema.parse({
        ...current,
        ...validatedPatch,
      });

      if (merged.recentProjects) {
        merged.recentProjects = [...new Set(merged.recentProjects)].slice(0, MAX_RECENT_PROJECTS);
      }

      await writeSettings(
        withPreservedEntries(
          withoutDefaultedKeys(merged, defaultedKeys, new Set(Object.keys(validatedPatch))),
          preserved,
          new Set(Object.keys(validatedPatch)),
        ),
        shouldCommit,
        runSettingsCommit,
        enterCommitPhase, admission?.verify,
      );
    };

    await enqueueSettingsWrite((shouldCommit, enterCommitPhase) =>
      withSettingsFileLock(() => runUpdate(shouldCommit, enterCommitPhase)),
    );
  };
  const service: ISettingService = {
    applyOrvletEngineMtpWinner: mtpWinner.apply,
    cancelOrvletEngineMtpWinner: mtpWinner.cancel,
    applyOrvletEngineTopologyWinner: topologyWinner.apply,
    cancelOrvletEngineTopologyWinner: topologyWinner.cancel,
    async get(): Promise<AppSettings> {
      await updateQueue;
      const result = await readSettingsWithMeta(readCache);
      if (!result.needsMigrationPersist) {
        return result.settings;
      }

      await enqueueSettingsWrite((shouldCommit, enterCommitPhase) =>
        withSettingsFileLock(async () => {
          const latest = await readSettingsWithMeta();
          if (!latest.needsMigrationPersist || latest.unreadable) {
            return;
          }

          await writeSettings(
            withPreservedEntries(withoutDefaultedKeys(latest.settings, latest.defaultedKeys), latest.preserved),
            shouldCommit,
            runSettingsCommit,
            enterCommitPhase,
          );
        }),
      );

      return (await readSettingsWithMeta(readCache)).settings;
    },

    update: (patch) => updateSettings(patch),

    async getSettingsFileStatus(): Promise<SettingsFileStatus> {
      await updateQueue;
      return toSettingsFileStatus(getSettingsFile(), (await readSettingsWithMeta(readCache)).unreadable);
    },

    async updateDataBaseDir(newDir: string | undefined): Promise<void> {
      // Refuse before copying any data when the settings file cannot be saved (specs/settings-structure.md).
      await readWritableSettings();
      const currentBaseDir = getDataBaseDir();
      const targetBaseDir = newDir?.trim() || homedir();
      if (currentBaseDir !== targetBaseDir) {
        log("copying data directory from", currentBaseDir, "to", targetBaseDir);
        await copyDataDirectory(currentBaseDir, targetBaseDir);
        log("data directory copy done");
      }

      await this.update({ dataBaseDir: newDir });
    },

    async ensureDefaultProject(userHomeDir: string): Promise<{ path: string; created: boolean }> {
      const path = join(userHomeDir, DEFAULT_PROJECT_NAME);
      let existedBefore = true;

      try {
        await access(path).catch(() => {
          existedBefore = false;
        });
        maybeThrowInjectedFsFault({ operation: "mkdir", path });
        await mkdir(path, { recursive: true });
      } catch (error) {
        log("ensureDefaultProject failed:", error);
        throw error;
      }

      return { path, created: !existedBefore };
    },

    async getManagedSettings(): Promise<Partial<AppSettings>> {
      const { policy } = await loadManagedPolicySettings();
      return policy;
    },

    getManagedPolicyFilePath(): string | undefined {
      return resolveManagedPolicyFilePath();
    },
  };

  registerAdmittedSettingsWriter(service, updateSettings);
  return service;
}
