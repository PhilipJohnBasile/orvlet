import { stat } from "node:fs/promises";
import { join } from "node:path";
import { hasBidiSpoofingChars, normalizeExecutableFileExtension } from "./file-open-apps/executableOpenGuard.js";

/**
 * Folder extensions macOS treats as packages (a folder Finder shows as one item and `open`
 * launches in an app). Lowercase, without the dot.
 */
const PACKAGE_EXTENSIONS = new Set([
  "workflow", "action", "pkg", "mpkg", "osax",
  "app", "appex", "bundle", "component", "dsym", "framework", "gputrace", "kext", "logarchive",
  "mdimporter", "photoslibrary", "playground", "plugin", "prefpane", "qlgenerator", "rtfd", "saver",
  "scptd", "sparsebundle", "trace", "xcarchive", "xcodeproj", "xcresult", "xcworkspace", "xpc",
]);

function isPackageName(path: string): boolean {
  return hasBidiSpoofingChars(path) || PACKAGE_EXTENSIONS.has(normalizeExecutableFileExtension(path));
}

/**
 * Whether "open in file manager" reveals the item in Finder (`open -R`) rather than opening it.
 * Plain folders open, including ones with a dot in their name (`my.project`, `~/.orvlet`). Files and
 * package bundles (an .app, a .gputrace) are revealed, because `open` would launch them in their
 * default app.
 */
export async function revealsInFinder(target: string, original = target): Promise<boolean> {
  if (isPackageName(original) || isPackageName(target)) return true;
  try {
    if (!(await stat(target)).isDirectory()) return true;
  } catch {
    return true;
  }
  try {
    return (await stat(join(target, "Contents", "Info.plist"))).isFile();
  } catch (error) {
    // A missing manifest is ordinary. Inaccessible metadata is inconclusive.
    const code = (error as NodeJS.ErrnoException).code;
    return code !== "ENOENT" && code !== "ENOTDIR";
  }
}
