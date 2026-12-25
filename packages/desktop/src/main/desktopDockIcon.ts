// Dock icon choice (specs/dock-icon-customization.md): Main applies the style from settings with
// app.dock.setIcon at startup and whenever the setting changes, and copies a custom image the user
// picked into Orvlet's data folder. Nothing is downloaded; the recolored styles are computed from the
// bundled icon.
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { NativeImage } from "electron";
import {
  DOCK_ICON_CUSTOM_MAX_BYTES,
  DOCK_ICON_PALETTES,
  isDockIconStyle,
  recolorDockIconBitmap,
  type DockIconStyle,
} from "@orvlet/shared/dock-icon";

export interface DockIconElectron {
  dock: { setIcon(image: NativeImage | string): void } | undefined;
  createFromPath(path: string): NativeImage;
  createFromBitmap(buffer: Buffer, options: { width: number; height: number }): NativeImage;
  createFromBuffer(buffer: Buffer): NativeImage;
}

export const CUSTOM_DOCK_ICON_FILE = "custom.png";

export function customDockIconPath(userDataDir: string): string {
  return join(userDataDir, "dock-icon", CUSTOM_DOCK_ICON_FILE);
}

export type DockIconApplyResult = "applied" | "default" | "unavailable";

/**
 * The image for a style, or null for the bundled default. A missing or unreadable custom image
 * falls back to the default icon.
 */
export async function resolveDockIconImage(input: {
  style: DockIconStyle;
  bundledIconPath: string;
  userDataDir: string;
  electron: Pick<DockIconElectron, "createFromPath" | "createFromBitmap" | "createFromBuffer">;
}): Promise<NativeImage | null> {
  const { style, electron } = input;
  if (style === "default") return null;
  if (style === "custom") {
    const bytes = await readFile(customDockIconPath(input.userDataDir)).catch(() => null);
    if (!bytes) return null;
    const image = electron.createFromBuffer(bytes);
    return image.isEmpty() ? null : image;
  }
  const base = electron.createFromPath(input.bundledIconPath);
  if (base.isEmpty()) return null;
  const { width, height } = base.getSize();
  const recolored = recolorDockIconBitmap(base.toBitmap(), DOCK_ICON_PALETTES[style]);
  return electron.createFromBitmap(Buffer.from(recolored), { width, height });
}

export async function applyDockIconStyle(input: {
  style: unknown;
  bundledIconPath: string;
  userDataDir: string;
  electron: DockIconElectron;
}): Promise<DockIconApplyResult> {
  const dock = input.electron.dock;
  if (!dock) return "unavailable";
  const style: DockIconStyle = isDockIconStyle(input.style) ? input.style : "default";
  const image = await resolveDockIconImage({ ...input, style });
  if (image) {
    dock.setIcon(image);
    return "applied";
  }
  const bundled = input.electron.createFromPath(input.bundledIconPath);
  if (!bundled.isEmpty()) dock.setIcon(bundled);
  return "default";
}

export type CustomDockIconResult = { ok: true } | { ok: false; problem: string };

/**
 * Validates the picked image (size limit, decodable) and stores a PNG copy at most 1024 px on its
 * longer side in Orvlet's data folder. The picked file itself is never kept open or referenced.
 */
/**
 * Validates a picked image (size limit, decodable) and stores a PNG copy at most `maxSide` px on its
 * longer side at `targetPath` (0600). The picked file itself is never kept open or referenced.
 */
export async function storeCustomImage(input: {
  sourcePath: string;
  targetPath: string;
  maxBytes: number;
  maxSide: number;
  electron: Pick<DockIconElectron, "createFromBuffer">;
}): Promise<CustomDockIconResult> {
  const info = await stat(input.sourcePath).catch(() => null);
  if (!info?.isFile()) return { ok: false, problem: "The chosen file could not be read." };
  if (info.size > input.maxBytes) {
    return { ok: false, problem: `The image is larger than ${Math.round(input.maxBytes / (1024 * 1024))} MB.` };
  }
  const image = input.electron.createFromBuffer(await readFile(input.sourcePath));
  if (image.isEmpty()) return { ok: false, problem: "The file is not an image Orvlet can read (PNG, JPEG or ICNS)." };
  const { width, height } = image.getSize();
  const longer = Math.max(width, height);
  const scaled =
    longer > input.maxSide ? image.resize(width >= height ? { width: input.maxSide } : { height: input.maxSide }) : image;
  await mkdir(join(input.targetPath, ".."), { recursive: true });
  await writeFile(input.targetPath, scaled.toPNG(), { mode: 0o600 });
  return { ok: true };
}

export function storeCustomDockIcon(input: {
  sourcePath: string;
  userDataDir: string;
  electron: Pick<DockIconElectron, "createFromBuffer">;
}): Promise<CustomDockIconResult> {
  return storeCustomImage({
    sourcePath: input.sourcePath,
    targetPath: customDockIconPath(input.userDataDir),
    maxBytes: DOCK_ICON_CUSTOM_MAX_BYTES,
    maxSide: 1024,
    electron: input.electron,
  });
}

export async function removeCustomDockIcon(userDataDir: string): Promise<void> {
  await rm(customDockIconPath(userDataDir), { force: true });
}
