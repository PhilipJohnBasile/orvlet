// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Dragging a local file out of the Review pane or file pills (specs/native-desktop-edges.md §8,
// specs/forge-files-worktree-dx.md). Strictly validates existing local regular files and refuses
// remote, relative, traversal, missing, or non-regular paths.
import { app, nativeImage } from "electron";
import type { IpcMainEvent, NativeImage } from "electron";
import { validateLocalDragFilePath, type LocalDragFileValidation } from "./desktopFileDragValidation.js";

export { validateLocalDragFilePath, type LocalDragFileValidation };

type Logger = { info: (...args: unknown[]) => void; warn: (...args: unknown[]) => void };

export async function startFileDrag(
  event: IpcMainEvent,
  payload: unknown,
  options: { logger: Logger; appIconPath: string },
): Promise<void> {
  const checked = await validateLocalDragFilePath(payload);
  if (!checked.ok) {
    options.logger.warn(`[file-drag] refused: ${checked.reason}`);
    return;
  }
  let icon: NativeImage;
  try {
    icon = await app.getFileIcon(checked.realPath, { size: "normal" });
  } catch {
    icon = nativeImage.createFromPath(options.appIconPath).resize({ width: 32, height: 32 });
  }
  if (event.sender.isDestroyed() || icon.isEmpty()) return;
  try {
    event.sender.startDrag({ file: checked.realPath, icon });
  } catch (error) {
    options.logger.warn("[file-drag] failed to start the drag", error);
  }
}
