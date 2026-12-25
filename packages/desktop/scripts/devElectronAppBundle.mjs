import { access, cp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

export const DEV_ELECTRON_APP_NAME = "Orvlet Dev";
export const DEV_ELECTRON_APP_BUNDLE_ID = "dev.orvlet.app.development";
// Copy of the version, see prepareDevElectronAppBundle The fingerprint is described.
// 5: the orvlet:// URL type is no longer declared (only the packaged app declares the scheme,
// specs/orvlet-links.md), so a development copy never becomes a LaunchServices handler.
export const DEV_ELECTRON_BUNDLE_FORMAT = 5;

function escapeXml(value) {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll('"', "&quot;");
}

function replacePlistString(plist, key, value) {
  const pattern = new RegExp(`(<key>${key}</key>\\s*<string>)[^<]*(</string>)`, "u");
  if (!pattern.test(plist)) {
    throw new Error(`Dev Electron Info.plist is missing ${key}`);
  }
  return plist.replace(
    pattern,
    (_match, prefix, suffix) => `${prefix}${escapeXml(value)}${suffix}`,
  );
}

// Privacy usage descriptions macOS requires before it can prompt for the Apple data connectors
// (specs/apple-connectors.md); packaged builds get the same keys from electron-builder extendInfo.
export const DEV_ELECTRON_PRIVACY_USAGE_DESCRIPTIONS = {
  NSCalendarsFullAccessUsageDescription:
    "Orvlet Dev reads your calendar events when a task you started uses the Calendar connector.",
  NSRemindersFullAccessUsageDescription:
    "Orvlet Dev reads your reminders, and creates one after you approve it, when a task uses the Reminders connector.",
  NSContactsUsageDescription:
    "Orvlet Dev searches your contacts when a task you started uses the Contacts connector.",
  // Notes, Mail, Music and Messages connectors (Automation / Apple Events).
  NSAppleEventsUsageDescription:
    "Orvlet Dev controls Notes, Mail, Music and Messages only when a task you started uses that connector; changes follow your approval settings, and sending a message always asks.",
  // Hardware buddy (specs/ble-hardware-buddy.md).
  NSBluetoothAlwaysUsageDescription:
    "Orvlet Dev connects to the Orvlet Buddy device you pick to show task status and receive its button presses.",
  // Voice input (specs/voice-input.md); stock Electron already declares a generic microphone text.
  NSSpeechRecognitionUsageDescription:
    "Orvlet Dev uses on-device speech recognition to turn your dictation into text.",
};

function appendPrivacyUsageDescriptions(plist) {
  const missing = Object.entries(DEV_ELECTRON_PRIVACY_USAGE_DESCRIPTIONS).filter(
    ([key]) => !plist.includes(`<key>${key}</key>`),
  );
  if (missing.length === 0) return plist;
  const closingDictIndex = plist.lastIndexOf("</dict>");
  if (closingDictIndex < 0) {
    throw new Error("Dev Electron Info.plist is missing its root dict");
  }
  const entries = missing
    .map(([key, value]) => `\t<key>${key}</key>\n\t<string>${escapeXml(value)}</string>\n`)
    .join("");
  return `${plist.slice(0, closingDictIndex)}${entries}${plist.slice(closingDictIndex)}`;
}

/**
 * Product name, bundle id and privacy texts of the macOS development copy of Electron. It declares
 * no URL scheme: only the packaged app declares orvlet:// (specs/orvlet-links.md). Only the copy is
 * changed, never the Electron in node_modules.
 */
export function patchDevElectronInfoPlist(plist) {
  let patched = replacePlistString(plist, "CFBundleDisplayName", DEV_ELECTRON_APP_NAME);
  patched = replacePlistString(patched, "CFBundleIdentifier", DEV_ELECTRON_APP_BUNDLE_ID);
  patched = replacePlistString(patched, "CFBundleName", DEV_ELECTRON_APP_NAME);
  return appendPrivacyUsageDescriptions(patched);
}

export function resolveDevElectronAppBundlePath({ runtimeRoot, electronVersion, arch }) {
  return join(runtimeRoot, `${electronVersion}-${arch}`, `${DEV_ELECTRON_APP_NAME}.app`);
}

export async function prepareDevElectronAppBundle({
  electronAppPath,
  runtimeRoot,
  electronVersion,
  arch,
}) {
  const appPath = resolveDevElectronAppBundlePath({ runtimeRoot, electronVersion, arch });
  const infoPlistPath = join(appPath, "Contents", "Info.plist");
  const sourceExecutablePath = join(electronAppPath, "Contents", "MacOS", "Electron");
  const existingExecutablePath = join(appPath, "Contents", "MacOS", "Electron");
  // Source binary identity fingerprint, written in .app Outward: put in Contents It is contaminated bundle The structure.
  const sourceStampPath = join(dirname(appPath), ".orvlet-dev-electron-source.json");
  // Instead of comparing binary contents (which takes ~100MB+ memory and disk I/O on every dev launch),
  // record size and mtime stamp in a metadata file.
  //
  // Do not compare source and destination mtime directly: cp may round timestamps to milliseconds,
  // losing sub-millisecond precision and preventing equality checks from matching.
  //
  // format field tracks bundle layout version: incrementing it forces a rebuild even if binary size/mtime haven't changed.
  const sourceStats = await stat(sourceExecutablePath).catch(() => undefined);
  const sourceStamp = sourceStats
    ? JSON.stringify({
        format: DEV_ELECTRON_BUNDLE_FORMAT,
        size: sourceStats.size,
        mtimeMs: sourceStats.mtimeMs,
      })
    : undefined;
  let needsCopy = true;
  try {
    const existingInfoPlist = await readFile(infoPlistPath, "utf8");
    await access(existingExecutablePath);
    const existingStamp = await readFile(sourceStampPath, "utf8");
    needsCopy =
      !existingInfoPlist.includes(`<string>${DEV_ELECTRON_APP_BUNDLE_ID}</string>`) ||
      existingInfoPlist.includes("<key>CFBundleURLTypes</key>") ||
      sourceStamp === undefined ||
      existingStamp !== sourceStamp;
  } catch {
    // The directory does not exist, the source is not created by this tool bundle, Here is a complete copy.
  }

  if (needsCopy) {
    // Remove this generated ignored runtime Not touching the directory node_modules or user data.
    await rm(appPath, { recursive: true, force: true });
    await rm(sourceStampPath, { force: true });
    await mkdir(dirname(appPath), { recursive: true });
    // verbatimSymlinks must open: Electron Framework.framework The relative symbol link
    // (Resources -> Versions/Current/Resources, Current -> A)The organization. fs.cp Supposedly, it will
    // Relative link to directed node_modules The absolute path, the main process can still be read, but GPU / network
    // Wait macOS The sandbox process allows only reading books bundle The directory, the link out will be blocked, appear as
    // "icudtl.dat not found in bundle" then "GPU process isn't usable. Goodbye.".
    await cp(electronAppPath, appPath, { recursive: true, verbatimSymlinks: true });
    const patchedInfoPlist = patchDevElectronInfoPlist(await readFile(infoPlistPath, "utf8"));
    await writeFile(infoPlistPath, patchedInfoPlist, "utf8");
    // The fingerprint is finally written: the next time when the midway fails, it will still be judged as a need for torture, and will not leave half finished cache.
    if (sourceStamp !== undefined) await writeFile(sourceStampPath, sourceStamp, "utf8");
  }

  return {
    appPath,
    executablePath: join(appPath, "Contents", "MacOS", "Electron"),
  };
}
