/**
 * Editors to detect and open -- detect editors installed on this Mac, resolve their icons, and build the open routes.
 */

import { mkdir, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createRequire } from "node:module";
import { join } from "node:path";
import { app, nativeImage } from "electron";
import type { EditorInfo } from "@orvlet/shared";
import { getOrvletDataRootDir } from "@orvlet/services/node";
import { logger } from "./logger.js";
import { editorDefsForPlatform, resolveEditorDefAppPath, type EditorDef } from "./editorOpenPlan.js";

const require = createRequire(import.meta.url);
const execFileAsync = promisify(execFile);

interface AppBundleInfoPlist {
  CFBundleIconFile?: string;
  CFBundleIconFiles?: string[];
  CFBundleIconName?: string;
  CFBundleIcons?: {
    CFBundlePrimaryIcon?: {
      CFBundleIconFiles?: string[];
      CFBundleIconName?: string;
    };
  };
}

interface ResolvedAppIconPath {
  candidateIconNames: string[];
  path: string | null;
  reason: "resolved" | "missing-plist" | "missing-icon-name" | "missing-icon-file";
}

interface ParsedIcnsPngCandidate {
  osType: string;
  size: number;
  image: Buffer;
}



export function getEditorDefsForCurrentPlatform(): EditorDef[] {
  return editorDefsForPlatform();
}

export { resolveEditorDefAppPath };

// Detection and icon conversion run plutil/sips as child processes; they run off the main thread
// and at most once per application lifetime (one in-flight promise shared by concurrent callers).
let cachedEditors: Promise<EditorInfo[]> | null = null;
let cachedIcnsModule: typeof import("@fiahfy/icns") | null | undefined;

function getIcnsModule(): typeof import("@fiahfy/icns") | null {
  if (cachedIcnsModule !== undefined) {
    return cachedIcnsModule;
  }

  try {
    cachedIcnsModule = require("@fiahfy/icns") as typeof import("@fiahfy/icns");
  } catch (error) {
    // Here before on the top of the module directly require("@fiahfy/icns").
    // Once the package is installed, it loses its dependence (this time it is pngjs), The main process will collapse directly in the file loading phase,
    // Even behind sips / file icon The downward path is not enough to implement. after changing to the demand, the lack of package is only downward icon analysis.
    cachedIcnsModule = null;
    logger.warn("[editors] loaded @fiahfy/icns Failure, the icon analysis will return to sips", {
      error: error instanceof Error ? error.message : String(error),
    });
  }

  return cachedIcnsModule;
}

async function readAppBundleInfoPlist(appPath: string): Promise<AppBundleInfoPlist | null> {
  try {
    const infoPlistPath = join(appPath, "Contents", "Info.plist");
    const { stdout } = await execFileAsync("plutil", ["-convert", "json", "-o", "-", infoPlistPath], {
      encoding: "utf8",
      timeout: 3000,
    });
    return JSON.parse(stdout) as AppBundleInfoPlist;
  } catch (error) {
    logger.warn("[editors] to read Info.plist Failure, the icon will return to file icon", {
      appPath,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

async function isRegularFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

async function resolveAppIconPath(appPath: string): Promise<ResolvedAppIconPath> {
  const plist = await readAppBundleInfoPlist(appPath);
  if (!plist) {
    return {
      candidateIconNames: [],
      path: null,
      reason: "missing-plist",
    };
  }

  // `defaults read` for many third parties .app not read CFBundleIconFile,
  // All the editors will return to the error Electron General file icon; here it is changed to direct analysis Info.plist.
  const iconNames = [
    plist.CFBundleIconFile,
    ...(plist.CFBundleIconFiles ?? []),
    ...(plist.CFBundleIcons?.CFBundlePrimaryIcon?.CFBundleIconFiles ?? []),
    plist.CFBundleIcons?.CFBundlePrimaryIcon?.CFBundleIconName,
    plist.CFBundleIconName,
  ].filter(
    (iconName): iconName is string => typeof iconName === "string" && iconName.trim().length > 0,
  );

  if (iconNames.length === 0) {
    return {
      candidateIconNames: [],
      path: null,
      reason: "missing-icon-name",
    };
  }

  for (const iconName of iconNames) {
    const candidateFileNames = iconName.endsWith(".icns")
      ? [iconName]
      : [iconName, `${iconName}.icns`];

    for (const candidateFileName of candidateFileNames) {
      const candidatePath = join(appPath, "Contents", "Resources", candidateFileName);
      // Ghostty Such applications will be simultaneously present in the same name resource directory and real .icns The document.
      // Only judging here existsSync, The directory will be read as an icon file after the directory
      // Finally resolve failure and return to the white system file icon. Here requires the candidate path must be documented.
      if (await isRegularFile(candidatePath)) {
        return {
          candidateIconNames: iconNames,
          path: candidatePath,
          reason: "resolved",
        };
      }
    }
  }

  return {
    candidateIconNames: iconNames,
    path: null,
    reason: "missing-icon-file",
  };
}

async function loadNativeImageFromIcnsViaPackage(
  editorId: string,
  appPath: string,
  icnsPath: string,
): Promise<Electron.NativeImage | null> {
  const icnsModule = getIcnsModule();
  if (!icnsModule) {
    return null;
  }

  const { Icns } = icnsModule;

  try {
    const icnsBuffer = await readFile(icnsPath);
    const icns = Icns.from(icnsBuffer);
    const pngCandidates = icns.images
      .map((image): ParsedIcnsPngCandidate | null => {
        const supportedIconType = Icns.supportedIconTypes.find(
          (iconType) => iconType.osType === image.osType,
        );
        if (!supportedIconType || supportedIconType.format !== "PNG") {
          return null;
        }
        return {
          osType: image.osType,
          size: supportedIconType.size,
          image: image.image,
        };
      })
      .filter((candidate): candidate is ParsedIcnsPngCandidate => candidate !== null)
      .sort((left, right) => right.size - left.size);

    if (pngCandidates.length === 0) {
      logger.info("[editors] @fiahfy/icns not analyzed PNG icon, The symbol will return sips", {
        editorId,
        appPath,
        icnsPath,
        availableIconTypes: icns.images.map((image) => image.osType),
      });
      return null;
    }

    for (const candidate of pngCandidates) {
      const icon = nativeImage.createFromBuffer(candidate.image);
      if (!icon.isEmpty()) {
        return icon;
      }
    }

    logger.warn("[editors] @fiahfy/icns has been analyzed PNG icon, but nativeImage still empty", {
      editorId,
      appPath,
      icnsPath,
      pngCandidateTypes: pngCandidates.map((candidate) => `${candidate.osType}:${candidate.size}`),
    });
    return null;
  } catch (error) {
    logger.warn("[editors] @fiahfy/icns Analysis fails, the icon will return to sips", {
      editorId,
      appPath,
      icnsPath,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

async function loadNativeImageFromIcnsViaSips(
  editorId: string,
  appPath: string,
  icnsPath: string,
): Promise<Electron.NativeImage | null> {
  const tempRootDir = join(getOrvletDataRootDir(), "editor-icon");
  let tempDirPath: string | null = null;

  try {
    await mkdir(tempRootDir, { recursive: true });
    tempDirPath = await mkdtemp(join(tempRootDir, "icon-"));
    const tempPngPath = join(tempDirPath, "icon.png");
    await execFileAsync("sips", ["-s", "format", "png", icnsPath, "--out", tempPngPath], {
      encoding: "utf8",
      timeout: 5000,
    });
    const pngBuffer = await readFile(tempPngPath);
    const icon = nativeImage.createFromBuffer(pngBuffer);
    if (icon.isEmpty()) {
      logger.warn("[editors] sips has been out PNG, but nativeImage still empty", {
        editorId,
        appPath,
        icnsPath,
        tempPngPath,
      });
      return null;
    }
    return icon;
  } catch (error) {
    logger.warn("[editors] .icns to turn PNG Failure, the icon will return to file icon", {
      editorId,
      appPath,
      icnsPath,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  } finally {
    if (tempDirPath) {
      await rm(tempDirPath, { recursive: true, force: true }).catch(() => {
        // Temporary directory cleaning failure does not affect the icon loading
      });
    }
  }
}

async function loadNativeImageFromIcns(
  editorId: string,
  appPath: string,
  icnsPath: string,
): Promise<Electron.NativeImage | null> {
  // Electron of nativeImage Not suitable for direct reading .icns,
  // Priority here npm Package to analyze PNG icon, Reduce the cost of the sub-system processes of each icon;
  // It is only unable to meet the old format or package case, Only back to macOS of sips.
  return (
    (await loadNativeImageFromIcnsViaPackage(editorId, appPath, icnsPath)) ??
    (await loadNativeImageFromIcnsViaSips(editorId, appPath, icnsPath))
  );
}

/**
 * from .app bundle of Info.plist Read more possible icon The field,
 * And then take .icns transformed PNG, Re-create real icons that can be used in the menu.
 * If the real symbols are not analyzed, again fallback to Electron of app.getFileIcon.
 */
export async function getAppIconDataUrl(editorId: string, appPath: string): Promise<string | null> {
  // Linux executables have no bundle icon; the system file icon is the fallback below.
  // Step 1: Try from .icns The document is real app The symbol
  const resolvedIcon: ResolvedAppIconPath =
    process.platform === "darwin"
      ? await resolveAppIconPath(appPath)
      : { path: null, reason: "missing-plist", candidateIconNames: [] };
  if (resolvedIcon.path) {
    const icon = await loadNativeImageFromIcns(editorId, appPath, resolvedIcon.path);
    if (icon && !icon.isEmpty()) {
      // The size is to the appropriate size ( 32x32 Use to display the menu)
      const resized = icon.resize({ width: 32, height: 32 });
      return `data:image/png;base64,${resized.toPNG().toString("base64")}`;
    }
  } else {
    logger.info("[editors] Not analyzed to the real app The icon will return to the icon file icon", {
      editorId,
      appPath,
      reason: resolvedIcon.reason,
      candidateIconNames: resolvedIcon.candidateIconNames,
    });
  }

  // Step 2: fallback to Electron of app.getFileIcon
  return app
    .getFileIcon(appPath, { size: "normal" })
    .then((icon) => `data:image/png;base64,${icon.toPNG().toString("base64")}`)
    .catch((error) => {
      logger.warn("[editors] obtained file icon failed", {
        editorId,
        appPath,
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    });
}

/**
 * Editor installed in the detection system/Terminal, return the list with the icon.
 * The results will be cache (alternate within the life cycle of the application).
 */
export function getInstalledEditors(): Promise<EditorInfo[]> {
  cachedEditors ??= detectInstalledEditors().catch((error: unknown) => {
    // A failed detection is not cached; the next request detects again.
    cachedEditors = null;
    throw error;
  });
  return cachedEditors;
}

async function detectInstalledEditors(): Promise<EditorInfo[]> {
  const installed = getEditorDefsForCurrentPlatform()
    .map((def) => {
      const appPath = resolveEditorDefAppPath(def);
      return appPath ? { def, appPath } : null;
    })
    .filter((entry): entry is { def: EditorDef; appPath: string } => entry !== null);

  const results = await Promise.all(
    installed.map(async ({ def, appPath }) => {
      const iconDataUrl = await getAppIconDataUrl(def.id, appPath);
      if (!iconDataUrl) {
        return null;
      }
      return { id: def.id, name: def.name, iconDataUrl };
    }),
  );

  return results.filter((r): r is EditorInfo => r !== null);
}
