// Reads the user-level project folders file and resolves the usable additional folders of a
// workspace (specs/multi-folder-projects.md, "Agent"). Asynchronous; re-reads only when the file's
// modification time, size or inode changes, so a change applies to the next tool call.
//
// Security: a folder widens the command sandbox and the containment checks, so every stored folder
// is checked again here against its real path. A folder that is missing, is not a folder, or
// resolves (through a symbolic link) to a forbidden place is ignored, never used.

import { readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { CommandSandboxScope } from "@orvlet/shared/command-sandbox";
import {
  EMPTY_PROJECT_FOLDERS_SETTINGS_FILE,
  PROJECT_FOLDERS_SETTINGS_PATH_SEGMENTS,
  PROJECT_FOLDER_REJECTION_MESSAGES,
  checkProjectFolder,
  isSameOrInsideFolder,
  parseProjectFoldersSettingsText,
  projectFoldersCandidateKeys,
  type ProjectFoldersSettingsFile,
  type ProjectFoldersState,
} from "@orvlet/shared/project-folders";

export function defaultProjectFoldersSettingsPath(home: string = homedir()): string {
  return join(home, ...PROJECT_FOLDERS_SETTINGS_PATH_SEGMENTS);
}

export interface ProjectFoldersStoreOptions {
  settingsPath?: string;
  homeDir?: string;
}

interface Loaded {
  key: string;
  file: ProjectFoldersSettingsFile;
  error?: string;
}

async function realOrUndefined(path: string): Promise<string | undefined> {
  try {
    return await realpath(path);
  } catch {
    return undefined;
  }
}

export class ProjectFoldersStore {
  private readonly settingsPath: string;

  private readonly homeDir: string;

  private loaded?: Loaded;

  constructor(options: ProjectFoldersStoreOptions = {}) {
    this.homeDir = options.homeDir ?? homedir();
    this.settingsPath = options.settingsPath ?? defaultProjectFoldersSettingsPath(this.homeDir);
  }

  get path(): string {
    return this.settingsPath;
  }

  async resolve(scope: CommandSandboxScope): Promise<ProjectFoldersState> {
    const loaded = await this.load();
    if (loaded.error) return { folders: [], ignored: [], settingsError: loaded.error };
    const root = scope.workspaceRoot?.trim();
    if (!root) return { folders: [], ignored: [] };
    const keys = projectFoldersCandidateKeys({
      workspacePath: root,
      workspaceIdentity: scope.workspaceIdentity ?? null,
    });
    const key = keys.find((candidate) => loaded.file.projects[candidate] !== undefined);
    const stored = key ? loaded.file.projects[key]!.folders : [];
    if (stored.length === 0) return { folders: [], ignored: [] };

    const realHome = (await realOrUndefined(this.homeDir)) ?? this.homeDir;
    const realPrimary = (await realOrUndefined(root)) ?? root;
    const folders: string[] = [];
    const ignored: ProjectFoldersState["ignored"] = [];
    for (const folder of stored) {
      // The lexical rules on the path as written, then on its real path (a link may point anywhere).
      const written = checkProjectFolder(folder, { primaryFolder: root, homeFolder: this.homeDir });
      if (written) {
        ignored.push({ path: folder, reason: PROJECT_FOLDER_REJECTION_MESSAGES[written] });
        continue;
      }
      const real = await realOrUndefined(folder);
      const info = real ? await stat(real).catch(() => undefined) : undefined;
      if (!real || !info) {
        ignored.push({ path: folder, reason: "The folder does not exist." });
        continue;
      }
      if (!info.isDirectory()) {
        ignored.push({ path: folder, reason: "This is not a folder." });
        continue;
      }
      const resolved = checkProjectFolder(real, { primaryFolder: realPrimary, homeFolder: realHome });
      if (resolved) {
        ignored.push({ path: folder, reason: PROJECT_FOLDER_REJECTION_MESSAGES[resolved] });
        continue;
      }
      if (folders.some((other) => isSameOrInsideFolder(real, other) || isSameOrInsideFolder(other, real))) {
        ignored.push({ path: folder, reason: PROJECT_FOLDER_REJECTION_MESSAGES.nested });
        continue;
      }
      folders.push(real);
    }
    return { folders, ignored };
  }

  private async load(): Promise<Loaded> {
    const info = await stat(this.settingsPath).catch(() => undefined);
    if (!info) {
      this.loaded = { key: "missing", file: EMPTY_PROJECT_FOLDERS_SETTINGS_FILE };
      return this.loaded;
    }
    const key = `${info.mtimeMs}:${info.size}:${info.ino}`;
    if (this.loaded?.key === key) return this.loaded;
    const text = await readFile(this.settingsPath, "utf8").catch((error: unknown) => {
      return new Error(error instanceof Error ? error.message : String(error));
    });
    if (text instanceof Error) {
      this.loaded = {
        key,
        file: EMPTY_PROJECT_FOLDERS_SETTINGS_FILE,
        error: `The project folders settings file could not be read: ${text.message}`,
      };
      return this.loaded;
    }
    const parsed = parseProjectFoldersSettingsText(text);
    this.loaded = parsed.ok
      ? { key, file: parsed.file }
      : { key, file: EMPTY_PROJECT_FOLDERS_SETTINGS_FILE, error: parsed.error };
    return this.loaded;
  }
}
