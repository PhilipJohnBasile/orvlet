// Host side of "Format after edits" (specs/auto-format.md): reads and writes the user-level file the
// agent runtime on this machine reads. Asynchronous I/O only; atomic writes under a file lock.

import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { atomicWritePrivateTextFile, withFileLock } from "@orvlet/shared/node";
import {
  AUTO_FORMAT_SETTINGS_PATH_SEGMENTS,
  EMPTY_AUTO_FORMAT_SETTINGS_FILE,
  autoFormatProjectKey,
  autoFormatSettingsRequestSchema,
  autoFormatSettingsUpdateSchema,
  isAutoFormatEnabled,
  isGitCheckpointsEnabled,
  isSecurityGuidanceEnabled,
  withGitCheckpointsEnabled,
  withSecurityGuidanceEnabled,
  parseAutoFormatSettingsText,
  serializeAutoFormatSettingsFile,
  withAutoFormatEnabled,
  type AutoFormatSettingsFile,
  type AutoFormatSettingsView,
  type AutoFormatTarget,
} from "@orvlet/shared/auto-format";

export interface AutoFormatSettingsOptions {
  env?: NodeJS.ProcessEnv;
  /** Test seam: absolute file path. */
  settingsPath?: string;
}

export function resolveAutoFormatSettingsPath(options: AutoFormatSettingsOptions = {}): string {
  if (options.settingsPath) return options.settingsPath;
  const env = options.env ?? process.env;
  const home = env.HOME?.trim() || homedir();
  return join(home, ...AUTO_FORMAT_SETTINGS_PATH_SEGMENTS);
}

interface LoadedAutoFormatSettings {
  /** null when the file does not exist. */
  file: AutoFormatSettingsFile | null;
  error?: string;
}

async function readAutoFormatSettingsFile(filePath: string): Promise<LoadedAutoFormatSettings> {
  let text: string;
  try {
    text = await readFile(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { file: null };
    return {
      file: null,
      error: `The format-after-edits settings file could not be read: ${
        error instanceof Error ? error.message : String(error)
      }`,
    };
  }
  const parsed = parseAutoFormatSettingsText(text);
  return parsed.ok ? { file: parsed.file } : { file: null, error: parsed.error };
}

function toView(
  filePath: string,
  loaded: LoadedAutoFormatSettings,
  target: AutoFormatTarget,
): AutoFormatSettingsView {
  const key = autoFormatProjectKey(target);
  return {
    filePath,
    key,
    enabled: isAutoFormatEnabled(loaded.file, key),
    securityGuidance: isSecurityGuidanceEnabled(loaded.file, key),
    gitCheckpoints: isGitCheckpointsEnabled(loaded.file, key, Boolean(loaded.error)),
    gitCheckpointsAllProjects: !loaded.error && loaded.file?.gitCheckpointsOff !== true,
    ...(loaded.error ? { error: loaded.error } : {}),
  };
}

function targetOf(value: { workspacePath?: string; workspaceIdentity?: string }): AutoFormatTarget {
  return {
    ...(value.workspacePath ? { workspacePath: value.workspacePath } : {}),
    ...(value.workspaceIdentity ? { workspaceIdentity: value.workspaceIdentity } : {}),
  };
}

export function createAutoFormatSettingsAccess(options: AutoFormatSettingsOptions = {}) {
  const filePath = resolveAutoFormatSettingsPath(options);
  return {
    filePath,

    async get(request: unknown = {}): Promise<AutoFormatSettingsView> {
      const target = targetOf(autoFormatSettingsRequestSchema.parse(request ?? {}));
      return toView(filePath, await readAutoFormatSettingsFile(filePath), target);
    },

    async set(update: unknown): Promise<AutoFormatSettingsView> {
      const parsed = autoFormatSettingsUpdateSchema.parse(update);
      const target = targetOf(parsed);
      const key = autoFormatProjectKey(target);
      const projectChange = parsed.enabled !== undefined || parsed.securityGuidance !== undefined || parsed.gitCheckpoints !== undefined;
      if (!key && projectChange) throw new Error("A project path or identity is required.");
      return withFileLock(filePath, async () => {
        const loaded = await readAutoFormatSettingsFile(filePath);
        if (loaded.error) {
          // Never replace a file that cannot be read back; the user fixes or removes it first.
          throw new Error(`${loaded.error} Fix or remove ${filePath}, then try again.`);
        }
        let next = loaded.file ?? EMPTY_AUTO_FORMAT_SETTINGS_FILE;
        if (key && parsed.enabled !== undefined) next = withAutoFormatEnabled(next, key, parsed.enabled);
        if (key && parsed.securityGuidance !== undefined) next = withSecurityGuidanceEnabled(next, key, parsed.securityGuidance);
        if (key && parsed.gitCheckpoints !== undefined) next = withGitCheckpointsEnabled(next, key, parsed.gitCheckpoints);
        if (parsed.gitCheckpointsAllProjects !== undefined) next = withGitCheckpointsEnabled(next, null, parsed.gitCheckpointsAllProjects);
        await atomicWritePrivateTextFile(filePath, serializeAutoFormatSettingsFile(next));
        return toView(filePath, { file: next }, target);
      });
    },
  };
}

export type AutoFormatSettingsAccess = ReturnType<typeof createAutoFormatSettingsAccess>;
