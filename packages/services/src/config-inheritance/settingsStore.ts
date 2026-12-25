// Settings file for config inheritance on the Host that owns the workspace
// (specs/config-inheritance.md, "Toggles and persistence"). Asynchronous I/O; written atomically,
// under a file lock, with mode 0600. An unreadable file is never overwritten.

import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { atomicWritePrivateTextFile, withFileLock } from "@orvlet/shared/node";
import {
  CONFIG_INHERITANCE_PATH_SEGMENTS,
  emptyConfigInheritanceFile,
  emptyWorkspaceInheritanceSettings,
  parseConfigInheritanceText,
  serializeConfigInheritanceFile,
  type ConfigInheritanceFile,
  type ConfigInheritanceUpdate,
} from "@orvlet/shared/config-inheritance";

export interface LoadedConfigInheritanceSettings {
  file: ConfigInheritanceFile;
  /** Set when the file exists but cannot be used; `file` then holds the defaults. */
  error?: string;
}

export function resolveUserHomeDirectory(env: NodeJS.ProcessEnv = process.env): string {
  return env.HOME?.trim() || homedir();
}

export function resolveConfigInheritanceSettingsPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(resolveUserHomeDirectory(env), ...CONFIG_INHERITANCE_PATH_SEGMENTS);
}

export async function readConfigInheritanceSettings(filePath: string): Promise<LoadedConfigInheritanceSettings> {
  let text: string;
  try {
    text = await readFile(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { file: emptyConfigInheritanceFile() };
    return {
      file: emptyConfigInheritanceFile(),
      error: `The config inheritance settings file could not be read: ${
        error instanceof Error ? error.message : String(error)
      }`,
    };
  }
  const parsed = parseConfigInheritanceText(text);
  return parsed.ok ? { file: parsed.file } : { file: emptyConfigInheritanceFile(), error: parsed.error };
}

/** Applies one update. Pure. `now` stamps approvals. */
export function applyConfigInheritanceUpdate(
  file: ConfigInheritanceFile,
  workspaceKey: string,
  update: ConfigInheritanceUpdate,
  now: number,
): ConfigInheritanceFile {
  const current = file.workspaces[workspaceKey] ?? emptyWorkspaceInheritanceSettings();
  const workspace = {
    projectSources: { ...current.projectSources },
    items: { ...current.items },
    mcpApprovals: { ...current.mcpApprovals },
  };
  let userSources = file.userSources;
  switch (update.action) {
    case "setSourceEnabled":
      if (update.scope === "user") userSources = { ...userSources, [update.tool]: update.enabled };
      else workspace.projectSources[update.tool] = update.enabled;
      break;
    case "setItemEnabled":
      workspace.items[update.itemId] = { enabled: update.enabled };
      break;
    case "approveMcpServer":
      workspace.mcpApprovals[update.itemId] = { sourceHash: update.sourceHash, approvedAt: now };
      workspace.items[update.itemId] = { enabled: true };
      break;
    case "revokeMcpServer":
      delete workspace.mcpApprovals[update.itemId];
      workspace.items[update.itemId] = { enabled: false };
      break;
  }
  return { ...file, userSources, workspaces: { ...file.workspaces, [workspaceKey]: workspace } };
}

/**
 * Runs `update` under the file lock against the current file and writes the result. Refuses when
 * the file exists but cannot be read, so a damaged file is never replaced silently.
 */
export async function updateConfigInheritanceSettings(
  filePath: string,
  update: (file: ConfigInheritanceFile) => ConfigInheritanceFile | Promise<ConfigInheritanceFile>,
): Promise<ConfigInheritanceFile> {
  return withFileLock(filePath, async () => {
    const loaded = await readConfigInheritanceSettings(filePath);
    if (loaded.error) throw new Error(`${loaded.error} Fix or remove ${filePath}, then try again.`);
    const next = await update(loaded.file);
    await atomicWritePrivateTextFile(filePath, serializeConfigInheritanceFile(next));
    return next;
  });
}
