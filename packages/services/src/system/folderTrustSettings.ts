// Host side of folder trust (specs/tool-approvals.md, "Folder trust"): reads and writes the
// user-level file that the agent runtime and the environment service on this machine read.
// Asynchronous I/O only; the file is written atomically, under a file lock, with mode 0600.

import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { atomicWritePrivateTextFile, withFileLock } from "@orvlet/shared/node";
import {
  EMPTY_FOLDER_TRUST_FILE,
  FOLDER_TRUST_PATH_SEGMENTS,
  folderTrustKey,
  folderTrustRequestSchema,
  folderTrustUpdateSchema,
  isFolderTrustedForAutomation,
  parseFolderTrustText,
  readFolderTrustState,
  serializeFolderTrustFile,
  withFolderTrustDecision,
  withFolderTrustMigration,
  type FolderTrustFile,
  type FolderTrustTarget,
  type FolderTrustView,
} from "@orvlet/shared/folder-trust";

export interface FolderTrustSettingsOptions {
  env?: NodeJS.ProcessEnv;
  /** Test seam: absolute file path. */
  settingsPath?: string;
  now?: () => number;
}

export function resolveFolderTrustPath(options: FolderTrustSettingsOptions = {}): string {
  if (options.settingsPath) return options.settingsPath;
  const env = options.env ?? process.env;
  const home = env.HOME?.trim() || homedir();
  return join(home, ...FOLDER_TRUST_PATH_SEGMENTS);
}

export interface LoadedFolderTrust {
  /** null when the file does not exist. */
  file: FolderTrustFile | null;
  error?: string;
}

export async function readFolderTrustFile(filePath: string): Promise<LoadedFolderTrust> {
  let text: string;
  try {
    text = await readFile(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { file: null };
    return {
      file: null,
      error: `The folder trust file could not be read: ${
        error instanceof Error ? error.message : String(error)
      }`,
    };
  }
  const parsed = parseFolderTrustText(text);
  return parsed.ok ? { file: parsed.file } : { file: null, error: parsed.error };
}

function toView(filePath: string, loaded: LoadedFolderTrust, target: FolderTrustTarget): FolderTrustView {
  const key = folderTrustKey(target);
  return {
    filePath,
    key,
    state: loaded.file ? readFolderTrustState(loaded.file, key) : "unknown",
    migrated: loaded.file?.migrated === true,
    automationAllowed: isFolderTrustedForAutomation({
      file: loaded.file,
      readError: Boolean(loaded.error),
      key,
    }),
    ...(loaded.error ? { error: loaded.error } : {}),
  };
}

export function createFolderTrustSettingsAccess(options: FolderTrustSettingsOptions = {}) {
  const filePath = resolveFolderTrustPath(options);
  const now = options.now ?? Date.now;

  return {
    filePath,

    async get(request: unknown = {}): Promise<FolderTrustView> {
      const target = folderTrustRequestSchema.parse(request ?? {});
      return toView(filePath, await readFolderTrustFile(filePath), target);
    },

    /** Gate used by the environment service before it starts a file-declared process. */
    async isAutomationAllowed(target: FolderTrustTarget): Promise<boolean> {
      return toView(filePath, await readFolderTrustFile(filePath), target).automationAllowed;
    },

    /**
     * A worktree Orvlet created from a trusted local project is trusted too (specs/worktrees.md,
     * "Folder trust"). Only an explicit `trusted` parent decision is copied, only to a local worktree
     * path, and never over a decision already recorded for the worktree. The parent's explicit
     * decision counts whether or not the desktop migrated the file (the gate fails closed either way).
     */
    async inheritWorktreeTrust(input: {
      parent: FolderTrustTarget;
      worktreePath: string;
    }): Promise<{ inherited: boolean }> {
      if (input.parent.workspaceIdentity?.trim()) return { inherited: false };
      const parentKey = folderTrustKey(input.parent);
      const worktreeKey = folderTrustKey({ workspacePath: input.worktreePath });
      if (!parentKey || !worktreeKey || parentKey === worktreeKey) return { inherited: false };
      return withFileLock(filePath, async () => {
        const loaded = await readFolderTrustFile(filePath);
        if (loaded.error) throw new Error(`${loaded.error} Fix or remove ${filePath}, then try again.`);
        const file = loaded.file;
        if (!file) return { inherited: false };
        if (readFolderTrustState(file, parentKey) !== "trusted") return { inherited: false };
        if (readFolderTrustState(file, worktreeKey) !== "unknown") return { inherited: false };
        const next = withFolderTrustDecision(file, worktreeKey, "trusted", "worktree", now());
        await atomicWritePrivateTextFile(filePath, serializeFolderTrustFile(next));
        return { inherited: true };
      });
    },

    async set(update: unknown): Promise<FolderTrustView> {
      const parsed = folderTrustUpdateSchema.parse(update);
      return withFileLock(filePath, async () => {
        const loaded = await readFolderTrustFile(filePath);
        if (loaded.error) {
          // Never replace a file that cannot be read back; the user fixes or removes it first.
          throw new Error(`${loaded.error} Fix or remove ${filePath}, then try again.`);
        }
        const current = loaded.file ?? EMPTY_FOLDER_TRUST_FILE;
        let next: FolderTrustFile;
        let target: FolderTrustTarget = {};
        if (parsed.action === "migrate") {
          next = withFolderTrustMigration(current, parsed.existingKeys, now());
        } else {
          target = {
            ...(parsed.workspacePath ? { workspacePath: parsed.workspacePath } : {}),
            ...(parsed.workspaceIdentity ? { workspaceIdentity: parsed.workspaceIdentity } : {}),
          };
          const key = folderTrustKey(target);
          if (!key) throw new Error("A project path or identity is required.");
          // A decision is only meaningful on a migrated host; deciding also completes migration so
          // the gate starts applying (existing projects are recorded by the renderer beforehand).
          next = withFolderTrustDecision(
            { ...current, migrated: true },
            key,
            parsed.decision,
            parsed.source,
            now(),
          );
        }
        if (next !== current || loaded.file === null) {
          await atomicWritePrivateTextFile(filePath, serializeFolderTrustFile(next));
        }
        return toView(filePath, { file: next }, target);
      });
    },
  };
}

export type FolderTrustSettingsAccess = ReturnType<typeof createFolderTrustSettingsAccess>;
