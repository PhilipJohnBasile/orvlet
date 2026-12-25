// Agent side of "Format after edits" (specs/auto-format.md): the per-project opt-in store and
// formatter detection behind the FormatterPort.

import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { FormatterCommand, FormatterPort, FormatterWorkspaceRef } from "@orvlet/contracts";
import {
  AUTO_FORMAT_SETTINGS_PATH_SEGMENTS,
  autoFormatProjectKey,
  isAutoFormatEnabled,
  isGitCheckpointsEnabled,
  isSecurityGuidanceEnabled,
  parseAutoFormatSettingsText,
  type AutoFormatSettingsFile,
} from "@orvlet/shared/auto-format";
import { FormatterDetector } from "./formatter-detection.js";

export { FormatterDetector, AUTO_FORMAT_MAX_FILE_BYTES, foldersUpTo } from "./formatter-detection.js";

export interface FormatterPortOptions {
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  /** Test seam: absolute path of the settings file. */
  settingsPath?: string;
}

/** Re-reads the settings file only when its modification time or size changed. */
export class AutoFormatSettingsStore {
  private cached?: { mtimeMs: number; size: number; file: AutoFormatSettingsFile | null; unreadable: boolean };

  constructor(private readonly settingsPath: string) {}

  async read(): Promise<AutoFormatSettingsFile | null> {
    return (await this.readState()).file;
  }

  /** The file, and whether it exists but could not be read (opt-ins then count as off). */
  async readState(): Promise<{ file: AutoFormatSettingsFile | null; unreadable: boolean }> {
    let info: { mtimeMs: number; size: number };
    try {
      info = await stat(this.settingsPath);
    } catch {
      this.cached = undefined;
      return { file: null, unreadable: false };
    }
    if (this.cached && this.cached.mtimeMs === info.mtimeMs && this.cached.size === info.size) {
      return { file: this.cached.file, unreadable: this.cached.unreadable };
    }
    let file: AutoFormatSettingsFile | null = null;
    try {
      const parsed = parseAutoFormatSettingsText(await readFile(this.settingsPath, "utf8"));
      // An invalid file means "off"; Settings shows the error.
      file = parsed.ok ? parsed.file : null;
    } catch {
      file = null;
    }
    this.cached = { mtimeMs: info.mtimeMs, size: info.size, file, unreadable: file === null };
    return { file, unreadable: file === null };
  }
}

/**
 * Whether Git step checkpoints are on for a project (specs/trajectory-time-travel-row3408.md,
 * "Turning checkpoints off"): the same user-level file Settings writes.
 */
export function createGitCheckpointSettings(options: FormatterPortOptions = {}) {
  const store = new AutoFormatSettingsStore(resolveAutoFormatSettingsPath(options));
  return {
    async enabled(workspace: { workspacePath?: string; workspaceIdentity?: string }): Promise<boolean> {
      const { file, unreadable } = await store.readState();
      return isGitCheckpointsEnabled(file, autoFormatProjectKey(workspace), unreadable);
    },
  };
}

export function resolveAutoFormatSettingsPath(options: FormatterPortOptions = {}): string {
  if (options.settingsPath) return options.settingsPath;
  const env = options.env ?? process.env;
  const home = options.homeDir ?? (env.HOME?.trim() || homedir());
  return join(home, ...AUTO_FORMAT_SETTINGS_PATH_SEGMENTS);
}

export function createFormatterPort(options: FormatterPortOptions = {}): FormatterPort {
  const store = new AutoFormatSettingsStore(resolveAutoFormatSettingsPath(options));
  const detector = new FormatterDetector({
    ...(options.env ? { env: options.env } : {}),
    ...(options.homeDir ? { homeDir: options.homeDir } : {}),
  });
  return {
    async autoFormatEnabled(workspace: FormatterWorkspaceRef): Promise<boolean> {
      const key = autoFormatProjectKey({
        workspacePath: workspace.workspaceRoot,
        ...(workspace.workspaceIdentity ? { workspaceIdentity: workspace.workspaceIdentity } : {}),
      });
      return isAutoFormatEnabled(await store.read(), key);
    },
    async securityGuidanceEnabled(workspace: FormatterWorkspaceRef): Promise<boolean> {
      const key = autoFormatProjectKey({
        workspacePath: workspace.workspaceRoot,
        ...(workspace.workspaceIdentity ? { workspaceIdentity: workspace.workspaceIdentity } : {}),
      });
      return isSecurityGuidanceEnabled(await store.read(), key);
    },
    async resolveFormatter(
      workspace: FormatterWorkspaceRef,
      filePath: string,
    ): Promise<FormatterCommand | undefined> {
      return detector.resolve(workspace.workspaceRoot, filePath);
    },
  };
}
