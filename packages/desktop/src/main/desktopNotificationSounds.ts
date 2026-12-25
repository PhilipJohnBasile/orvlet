// Notification sounds beyond the two bundled ones (specs/app-ui-refresh-2026-10.md §12, ledger row
// 1843): the system sounds of macOS, audio files the user imported, and the native player for both.
// The module owns one folder of imported files (`<userData>/notification-sounds`) with an index of
// the user's original file names. Paths are never taken from a renderer request: a choice names a
// system sound or a generated file id, and each is resolved inside its own folder.
import { spawn, type ChildProcess } from "node:child_process";
import { constants } from "node:fs";
import { copyFile, lstat, mkdir, readdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import { randomUUID } from "node:crypto";
import {
  IMPORTED_SOUND_EXTENSIONS,
  IMPORTED_SOUND_FILE_PATTERN,
  IMPORTED_SOUND_MAX_BYTES,
  IMPORTED_SOUND_MAX_COUNT,
  SYSTEM_SOUND_NAME_PATTERN,
  planNotificationSound,
  type NotificationSoundChoice,
  type NotificationSoundOption,
} from "@orvlet/shared/notification-sounds";

export const MACOS_SYSTEM_SOUND_DIRECTORY = "/System/Library/Sounds";
const SYSTEM_SOUND_EXTENSIONS: ReadonlySet<string> = new Set([".aiff", ".aif", ".caf", ".wav"]);
const INDEX_FILE = "index.json";
/** A native sound that plays longer than this is stopped. */
export const NATIVE_SOUND_MAX_MS = 15_000;

export type SpawnPlayer = (command: string, args: string[]) => Pick<ChildProcess, "on" | "kill" | "unref">;

export interface NotificationSoundCatalogDeps {
  platform: NodeJS.Platform;
  /** Folder of the system sounds (macOS only). */
  systemDirectory?: string;
  /** Folder that holds imported files and their index. */
  importDirectory: string;
  spawnPlayer?: SpawnPlayer;
  setTimer?: (callback: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  newId?: () => string;
}

export interface NotificationSoundCatalog {
  listSystem(): Promise<NotificationSoundOption[]>;
  listImported(): Promise<NotificationSoundOption[]>;
  /** Copies a chosen audio file into the app's folder; refuses anything that is not a small audio file. */
  importFile(path: string): Promise<{ ok: true; choice: NotificationSoundChoice } | { ok: false; error: string }>;
  remove(choice: NotificationSoundChoice): Promise<boolean>;
  /** The file a native choice plays, or null (not native, not present, unsafe). */
  resolveNativePath(choice: NotificationSoundChoice): Promise<string | null>;
  /** Plays a native choice with the system player; false when it cannot (not macOS, missing file). */
  playNative(choice: NotificationSoundChoice): Promise<boolean>;
}

async function readIndex(directory: string): Promise<Record<string, string>> {
  try {
    const parsed = JSON.parse(await readFile(join(directory, INDEX_FILE), "utf8")) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
    const index: Record<string, string> = {};
    for (const [fileName, label] of Object.entries(parsed as Record<string, unknown>)) {
      if (IMPORTED_SOUND_FILE_PATTERN.test(fileName) && typeof label === "string") index[fileName] = label.slice(0, 120);
    }
    return index;
  } catch {
    return {};
  }
}

async function writeIndex(directory: string, index: Record<string, string>): Promise<void> {
  const target = join(directory, INDEX_FILE);
  const temporary = `${target}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify(index, null, 2)}\n`, "utf8");
  await rename(temporary, target);
}

export function createNotificationSoundCatalog(deps: NotificationSoundCatalogDeps): NotificationSoundCatalog {
  const systemDirectory = deps.systemDirectory ?? MACOS_SYSTEM_SOUND_DIRECTORY;
  const spawnPlayer: SpawnPlayer =
    deps.spawnPlayer ?? ((command, args) => spawn(command, args, { stdio: "ignore", detached: false }));
  const setTimer = deps.setTimer ?? ((callback, ms) => setTimeout(callback, ms));
  const clearTimer = deps.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  const newId = deps.newId ?? randomUUID;
  const isMac = deps.platform === "darwin";

  const listSystem = async (): Promise<NotificationSoundOption[]> => {
    if (!isMac) return [];
    try {
      const entries = await readdir(systemDirectory, { withFileTypes: true });
      return entries
        .filter((entry) => entry.isFile() && SYSTEM_SOUND_EXTENSIONS.has(extname(entry.name).toLowerCase()))
        .map((entry) => basename(entry.name, extname(entry.name)))
        .filter((name) => SYSTEM_SOUND_NAME_PATTERN.test(name))
        .sort((left, right) => left.localeCompare(right))
        .map((name) => ({ choice: `system:${name}` as NotificationSoundChoice, label: name }));
    } catch {
      return [];
    }
  };

  const listImported = async (): Promise<NotificationSoundOption[]> => {
    const index = await readIndex(deps.importDirectory);
    const present = new Set(
      (await readdir(deps.importDirectory).catch(() => [] as string[])).filter((name) => IMPORTED_SOUND_FILE_PATTERN.test(name)),
    );
    return Object.entries(index)
      .filter(([fileName]) => present.has(fileName))
      .sort(([, left], [, right]) => left.localeCompare(right))
      .map(([fileName, label]) => ({ choice: `file:${fileName}` as NotificationSoundChoice, label }));
  };

  const resolveNativePath = async (choice: NotificationSoundChoice): Promise<string | null> => {
    const plan = planNotificationSound(choice);
    if (plan.kind === "system") {
      if (!isMac || !SYSTEM_SOUND_NAME_PATTERN.test(plan.name)) return null;
      for (const extension of SYSTEM_SOUND_EXTENSIONS) {
        const candidate = join(systemDirectory, `${plan.name}${extension}`);
        const info = await lstat(candidate).catch(() => null);
        if (info?.isFile()) return candidate;
      }
      return null;
    }
    if (plan.kind === "file") {
      if (!IMPORTED_SOUND_FILE_PATTERN.test(plan.fileName)) return null;
      const candidate = join(deps.importDirectory, plan.fileName);
      const info = await lstat(candidate).catch(() => null);
      return info?.isFile() && !info.isSymbolicLink() ? candidate : null;
    }
    return null;
  };

  return {
    listSystem,
    listImported,
    resolveNativePath,
    async importFile(path) {
      const extension = extname(path).slice(1).toLowerCase();
      if (!(IMPORTED_SOUND_EXTENSIONS as readonly string[]).includes(extension)) {
        return { ok: false, error: `Choose a ${IMPORTED_SOUND_EXTENSIONS.join(", ")} audio file.` };
      }
      const info = await lstat(path).catch(() => null);
      if (!info) return { ok: false, error: "That file could not be found." };
      // A link could point anywhere; only a regular file the user chose is copied.
      if (info.isSymbolicLink() || !info.isFile()) return { ok: false, error: "Choose an audio file, not a folder or a link." };
      if (info.size === 0) return { ok: false, error: "That audio file is empty." };
      if (info.size > IMPORTED_SOUND_MAX_BYTES) {
        return { ok: false, error: `Choose an audio file under ${IMPORTED_SOUND_MAX_BYTES / (1024 * 1024)} MB.` };
      }
      await mkdir(deps.importDirectory, { recursive: true });
      const index = await readIndex(deps.importDirectory);
      if (Object.keys(index).length >= IMPORTED_SOUND_MAX_COUNT) {
        return { ok: false, error: `Remove one of your ${IMPORTED_SOUND_MAX_COUNT} imported sounds first.` };
      }
      const fileName = `${newId()}.${extension}`;
      if (!IMPORTED_SOUND_FILE_PATTERN.test(fileName)) return { ok: false, error: "Could not name the imported sound." };
      await copyFile(path, join(deps.importDirectory, fileName), constants.COPYFILE_EXCL);
      await writeIndex(deps.importDirectory, { ...index, [fileName]: basename(path).slice(0, 120) });
      return { ok: true, choice: `file:${fileName}` as NotificationSoundChoice };
    },
    async remove(choice) {
      const plan = planNotificationSound(choice);
      if (plan.kind !== "file" || !IMPORTED_SOUND_FILE_PATTERN.test(plan.fileName)) return false;
      const index = await readIndex(deps.importDirectory);
      if (!(plan.fileName in index)) return false;
      delete index[plan.fileName];
      await writeIndex(deps.importDirectory, index);
      await unlink(join(deps.importDirectory, plan.fileName)).catch(() => undefined);
      return true;
    },
    async playNative(choice) {
      // The system player is macOS's `afplay`; elsewhere the caller falls back to the default sound.
      if (!isMac) return false;
      const path = await resolveNativePath(choice);
      if (!path) return false;
      const size = await stat(path).then((info) => info.size).catch(() => 0);
      if (size === 0 || size > IMPORTED_SOUND_MAX_BYTES * 4) return false;
      return new Promise<boolean>((resolve) => {
        let settled = false;
        const child = spawnPlayer("/usr/bin/afplay", [path]);
        const timer = setTimer(() => {
          child.kill();
          finish(true);
        }, NATIVE_SOUND_MAX_MS);
        const finish = (played: boolean) => {
          if (settled) return;
          settled = true;
          clearTimer(timer);
          resolve(played);
        };
        child.on("error", () => finish(false));
        child.on("exit", (code: number | null) => finish(code === 0));
        child.unref();
      });
    },
  };
}
