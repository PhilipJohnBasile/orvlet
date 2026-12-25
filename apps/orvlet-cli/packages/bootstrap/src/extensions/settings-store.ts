// Reads and writes `~/.orvlet/cli/extensions.json` (specs/extensions.md, "Settings file") and the
// folder trust decision project extensions need.
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  EMPTY_EXTENSION_SETTINGS,
  EXTENSION_SETTINGS_PATH_SEGMENTS,
  parseExtensionSettingsText,
  PROJECT_EXTENSIONS_PATH_SEGMENTS,
  serializeExtensionSettings,
  USER_EXTENSIONS_PATH_SEGMENTS,
  withExtensionSettingsEntry,
  type ExtensionSettingsFile,
  type ExtensionSettingsPatch,
} from "@orvlet/shared/extension-settings";
import { readFolderTrustState } from "@orvlet/shared/folder-trust";
import { EXTENSION_ALLOWLIST_PATH_SEGMENTS } from "@orvlet/shared/extension-allowlist";
import { atomicWritePrivateTextFile } from "@orvlet/shared/node";
import { loadFolderTrustSnapshot, resolveFolderTrustFilePath } from "../app/folder-trust-hook-policy.js";

export interface ExtensionPaths {
  userDirectory: string;
  settingsFile: string;
  folderTrustFile: string;
  /** The extension allowlist (specs/extension-allowlist.md); read only, the local Host writes it. */
  allowlistFile: string;
}

export function resolveExtensionPaths(env: NodeJS.ProcessEnv = process.env): ExtensionPaths {
  const home = env.HOME?.trim() || homedir();
  return {
    userDirectory: join(home, ...USER_EXTENSIONS_PATH_SEGMENTS),
    settingsFile: join(home, ...EXTENSION_SETTINGS_PATH_SEGMENTS),
    folderTrustFile: resolveFolderTrustFilePath(env),
    allowlistFile: join(home, ...EXTENSION_ALLOWLIST_PATH_SEGMENTS),
  };
}

export function projectExtensionsDirectory(workspacePath: string): string {
  return join(workspacePath, ...PROJECT_EXTENSIONS_PATH_SEGMENTS);
}

export interface LoadedExtensionSettings {
  file: ExtensionSettingsFile;
  /** Set when the file exists but cannot be read or parsed. */
  error?: string;
}

export async function readExtensionSettings(path: string): Promise<LoadedExtensionSettings> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { file: EMPTY_EXTENSION_SETTINGS };
    return { file: EMPTY_EXTENSION_SETTINGS, error: "The extension settings file cannot be read." };
  }
  const parsed = parseExtensionSettingsText(text);
  return parsed.ok ? { file: parsed.file } : { file: EMPTY_EXTENSION_SETTINGS, error: parsed.error };
}

let writeQueue: Promise<void> = Promise.resolve();

/** Changes one entry; refuses to replace a file that cannot be read. Writes are serialized. */
export async function updateExtensionSettings(
  path: string,
  id: string,
  patch: ExtensionSettingsPatch,
): Promise<{ ok: true } | { ok: false; message: string }> {
  const run = writeQueue.then(async (): Promise<{ ok: true } | { ok: false; message: string }> => {
    const current = await readExtensionSettings(path);
    if (current.error) {
      return {
        ok: false,
        message: `${current.error} Fix or remove ${path}; Orvlet does not overwrite it.`,
      };
    }
    const next = withExtensionSettingsEntry(current.file, id, patch);
    await atomicWritePrivateTextFile(path, serializeExtensionSettings(next));
    return { ok: true };
  });
  writeQueue = run.then(
    () => undefined,
    () => undefined,
  );
  return await run;
}

/** Project extensions need an explicit "trusted" decision; undecided or unreadable is not trusted. */
export async function isFolderExplicitlyTrusted(
  folderTrustFile: string,
  workspaceKey: string,
): Promise<boolean> {
  const snapshot = await loadFolderTrustSnapshot(folderTrustFile);
  if (snapshot.readError || !snapshot.file) return false;
  return readFolderTrustState(snapshot.file, workspaceKey) === "trusted";
}
