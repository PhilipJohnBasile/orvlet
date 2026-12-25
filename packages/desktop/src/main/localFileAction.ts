// Open, Reveal in Finder, Quick Look and Share for a local file search result (specs/local-file-search.md).
// Main acts only on an absolute path to an existing regular file (no symlink); nothing else.
import { lstat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { BrowserWindow, shell, type WebContents } from "electron";
import {
  createExecutableFileOpenConfirmer,
  isExecutableFilePath,
  type ConfirmExecutableFileOpen,
} from "./file-open-apps/executableOpenGuard.js";
import { openDesktopPath } from "./file-open-apps/openDesktopPath.js";

export type LocalFileAction = "open" | "reveal" | "quick-look" | "share";

export interface LocalFileActionDeps {
  confirmExecutableOpen?: ConfirmExecutableFileOpen;
  platform?: NodeJS.Platform;
}

export async function runLocalFileAction(
  sender: WebContents,
  payload: { action?: unknown; path?: unknown },
  deps: LocalFileActionDeps = {},
): Promise<{ ok: boolean; error?: string; cancelled?: boolean }> {
  const action = payload?.action;
  const path = payload?.path;
  if (action !== "open" && action !== "reveal" && action !== "quick-look" && action !== "share") return { ok: false, error: "Unknown action." };
  if (typeof path !== "string" || !isAbsolute(path) || path.includes("\0")) return { ok: false, error: "Not an absolute path." };
  const info = await lstat(path).catch(() => undefined);
  if (!info?.isFile()) return { ok: false, error: "The file is no longer there." };
  if (action === "reveal") {
    shell.showItemInFolder(path);
    return { ok: true };
  }
  if (action === "open") {
    if (await isExecutableFilePath(path, deps.platform)) {
      const confirm =
        deps.confirmExecutableOpen ??
        createExecutableFileOpenConfirmer({
          parentWindow: () => {
            const owner = BrowserWindow.fromWebContents(sender);
            return owner && !owner.isDestroyed() ? owner : null;
          },
        });
      if (!(await confirm(path))) {
        return { ok: true, cancelled: true };
      }
    }
    const error = await openDesktopPath(path, deps.platform);
    return error ? { ok: false, error } : { ok: true };
  }
  const window = BrowserWindow.fromWebContents(sender);
  if (!window || window.isDestroyed() || !window.isVisible()) return { ok: false, error: "No active window for this file action." };
  if (process.platform !== "darwin") return { ok: false, error: "This file action requires macOS." };
  if (action === "share") {
    try {
      const { ShareMenu } = await import("electron");
      if (window.isDestroyed() || !window.isVisible()) return { ok: false, error: "No active window for sharing." };
      new ShareMenu({ filePaths: [path] }).popup({ window });
    } catch {
      return { ok: false, error: "The Share menu is unavailable." };
    }
  } else {
    window.previewFile(path);
  }
  return { ok: true };
}
