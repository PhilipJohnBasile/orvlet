import { join } from "node:path";
import { access } from "node:fs/promises";
import type { StdioStream } from "@orvlet/server/remote/backend.js";
import { quotePosixPathArg } from "@orvlet/server/remote/posixShell.js";

export const REMOTE_BASE = "~/.orvlet/server";

export interface RemoteAssetDeployOptions {
  /** Cancels the current connection initialization; no further remote staging is written after it fires. */
  signal?: AbortSignal;
  /**
   * Local directory holding this app version's remote asset release (`manifest-<platform>.json`,
   * `server/`, `node/`, `node-pty/`, `orvlet/`, `tools/`). Files are uploaded from here only.
   */
  releaseDir?: string | null;
}

export interface DeployLoggers {
  log: (...args: unknown[]) => void;
  logWarn: (...args: unknown[]) => void;
}

export async function fileExists(...pathParts: string[]): Promise<boolean> {
  const fullPath = join(...pathParts);
  try {
    await access(fullPath);
    return true;
  } catch {
    return false;
  }
}

export function buildRemoteMoveCommand(sourcePath: string, targetPath: string): string {
  // Some remote shells define mv as an alias/function (for example mv -i).
  // When installing via non-interactive ssh exec, an overwrite confirmation would hang with no one at the terminal; here the command is wrapped to avoid the alias/function,
  // At the same time -f is added to force overwrite, ensuring the temporary file replacement does not wait for interactive confirmation.
  return `command mv -f ${quotePosixPathArg(sourcePath)} ${quotePosixPathArg(targetPath)}`;
}

export function buildRemoteChmodExecutableCommand(filePath: string): string {
  // and mv as well, chmod It may also be remote shell customized; use command Make sure the real order is called.
  return `command chmod +x ${quotePosixPathArg(filePath)}`;
}

export function buildRemoteExecutableReplaceCommand(
  sourcePath: string,
  targetPath: string,
): string {
  return `${buildRemoteChmodExecutableCommand(sourcePath)} && ${buildRemoteMoveCommand(sourcePath, targetPath)}`;
}

export function createMissingRemoteAssetError(
  platformArch: string,
  releaseDir: string | null | undefined,
  missingPaths: readonly string[],
): Error {
  // Remote assets other than the Node.js runtime are uploaded from this computer and never downloaded,
  // so a missing file is a build/packaging problem the user can fix locally; say which and how.
  const location = releaseDir
    ? `missing: ${missingPaths.join(", ")}`
    : "no local remote asset release is configured";
  return new Error(
    `Remote workspace files for ${platformArch} are not available on this computer (${location}). ` +
      "Orvlet uploads these files over your connection and never downloads them (only the Node.js runtime is downloaded on demand by the desktop app). " +
      "Run `pnpm prepare:remote-assets` in a development checkout, or use a packaged build that includes remote assets.",
  );
}

export function waitForClose(stream: StdioStream): Promise<void> {
  return new Promise((resolve, reject) => {
    let stderrText = "";
    stream.stderr.on("data", (chunk: Buffer | string) => {
      if (stderrText.length >= 2048) {
        return;
      }
      stderrText += chunk.toString();
    });

    stream.onClose((code) => {
      // Just wait before close Without the scrutiny output code, remote command failure will be considered to be successfully continued to be executed.
      // This will lead to the implementation of the link to write failure as “accomplished” (even to continue writing) version), Creating a false state of success.
      if (code !== 0) {
        const stderrSummary = stderrText.trim();
        reject(
          new Error(
            stderrSummary.length > 0
              ? `[deploy] remote command failed with exit code ${code}: ${stderrSummary}`
              : `[deploy] remote command failed with exit code ${code}`,
          ),
        );
        return;
      }
      resolve();
    });
  });
}
