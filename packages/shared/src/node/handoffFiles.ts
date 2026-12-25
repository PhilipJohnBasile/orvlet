// The files a task handoff copies to a runner (specs/headless-server.md, "Runners"; specs/cloud-runner-sessions.md,
// "Desktop: Move to runner"). One rule for `orvlet runner handoff` and the desktop's Move to runner.
import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { isSecretFilePath } from "../secret-file-paths.js";
import { runHardenedGit } from "./hardened-git/index.js";

export interface HandoffFileSelection {
  files: string[];
  /** Files that may contain secrets (`.env`, keys…), left out unless the user asked for them. */
  skippedSecrets: string[];
  /** Folders Git lists as one entry (nested repositories); their content is never copied. */
  skippedFolders: string[];
}

/**
 * The tracked and untracked, non-ignored files Git sees in `cwd` (hardened at `read` trust,
 * specs/git-hardening.md). A folder that is not a Git repository is refused with `notRepository`.
 */
export async function listGitVisibleFiles(cwd: string, notRepository: string): Promise<string[]> {
  const result = await runHardenedGit(cwd, ["ls-files", "-co", "--exclude-standard", "-z"], {
    trust: "read",
    maxOutputBytes: 64 * 1024 * 1024,
  }).catch(() => null);
  if (!result || result.exitCode !== 0 || result.abnormal) {
    throw new Error(notRepository);
  }
  return result.stdoutBytes.toString("utf8").split("\0").filter(Boolean);
}

/**
 * The files a handoff copies: regular files and symbolic links (stored as links) that Git lists and
 * that exist. A folder entry (a nested repository, which Git lists as `nested/`) is left out with its
 * content, and files that may contain secrets are left out unless `includeSecrets` (the user's
 * explicit choice).
 */
export async function selectHandoffFiles(
  localCwd: string,
  listed: readonly string[],
  includeSecrets: boolean,
): Promise<HandoffFileSelection> {
  const selection: HandoffFileSelection = { files: [], skippedSecrets: [], skippedFolders: [] };
  for (const file of listed) {
    const info = await lstat(join(localCwd, file)).catch(() => undefined);
    if (!info) continue;
    if (info.isDirectory()) {
      selection.skippedFolders.push(file);
      continue;
    }
    if (!info.isFile() && !info.isSymbolicLink()) continue;
    if (!includeSecrets && isSecretFilePath(file)) {
      selection.skippedSecrets.push(file);
      continue;
    }
    selection.files.push(file);
  }
  return selection;
}
