// Folder trust for project configuration (specs/project-config-trust.md). Configuration loading is
// synchronous, so the folder-trust file is read synchronously here, like the configuration files
// themselves. Fails closed: a missing, unmigrated or unreadable file trusts nothing.
import { readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
  FOLDER_TRUST_PATH_SEGMENTS,
  folderTrustKey,
  isFolderTrustedForAutomation,
  parseFolderTrustText,
  readFolderTrustState,
  type FolderTrustFile,
} from "@orvlet/shared/folder-trust";

export function resolveFolderTrustFilePath(env: Record<string, string | undefined> | undefined): string {
  return join(env?.HOME?.trim() || homedir(), ...FOLDER_TRUST_PATH_SEGMENTS);
}

function readTrustFile(path: string): { file: FolderTrustFile | null; readError: boolean } {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    return { file: null, readError: (error as NodeJS.ErrnoException).code !== "ENOENT" };
  }
  const parsed = parseFolderTrustText(text);
  return parsed.ok ? { file: parsed.file, readError: false } : { file: null, readError: true };
}

/**
 * Whether the working folder has an explicit `trusted` decision. The key is the workspace key
 * (`workspaceIdentity?.trim() || workspacePath`); a local folder is also looked up by its real path,
 * which is what `orvlet trust` records. An explicit `untrusted` for either spelling wins.
 */
export function isProjectFolderTrusted(input: {
  env?: Record<string, string | undefined>;
  workingDirectory: string;
  workspaceIdentity?: string;
}): boolean {
  const { file, readError } = readTrustFile(resolveFolderTrustFilePath(input.env));
  if (readError || !file) return false;
  const workspacePath = resolve(input.workingDirectory);
  const key = folderTrustKey({ workspacePath, workspaceIdentity: input.workspaceIdentity });
  const keys = new Set<string>(key ? [key] : []);
  if (!input.workspaceIdentity?.trim()) {
    try {
      const real = folderTrustKey({ workspacePath: realpathSync(workspacePath) });
      if (real) keys.add(real);
    } catch {
      // A folder that cannot be resolved is looked up by its given path only.
    }
  }
  const all = [...keys];
  if (all.some((candidate) => readFolderTrustState(file, candidate) === "untrusted")) return false;
  return all.some((candidate) => isFolderTrustedForAutomation({ file, key: candidate }));
}
