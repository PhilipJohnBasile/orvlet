import { execFile } from "node:child_process";
import { BrowserWindow, ipcMain } from "electron";
import { PlatformChannels } from "@orvlet/shared";
import { desktopMacHelperPath } from "./desktopMacHelperPath.js";

let hapticFeedback = true;
let lastFeedback = -Infinity;

export function setDesktopHapticFeedback(value: boolean): void {
  hapticFeedback = value;
}

export function registerDesktopHaptics(mayUseNativeSurfaces: () => boolean): void {
  ipcMain.on(PlatformChannels.TriggerHapticFeedback, ({ sender }, pattern: unknown) => {
    if (pattern !== "alignment" && pattern !== "levelChange" && pattern !== "generic") return;
    if (!hapticFeedback || !mayUseNativeSurfaces() || !BrowserWindow.fromWebContents(sender)?.isFocused()) return;
    const helper = desktopMacHelperPath("mac-desktop-integration", "orvlet-haptics");
    const now = performance.now();
    if (!helper || now - lastFeedback < 100) return;
    lastFeedback = now;
    execFile(helper, [pattern], { timeout: 2_000 }, () => { /* Optional feedback, including on unsupported hardware. */ });
  });
}
