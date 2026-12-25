import { spawn } from "node:child_process";
import { mkdtemp, mkdir, readdir, readFile, rm, cp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const scriptDirectory = dirname(fileURLToPath(import.meta.url));
const packageRoot = resolve(scriptDirectory, "..");
const shortcutsRoot = join(packageRoot, "native", "shortcuts");
const projectPath = join(shortcutsRoot, "OrvletAppIntents.xcodeproj");
const extensionProductName = "OrvletAppIntentsExtension.appex";
const extensionBundleName = "OrvletAppIntents.appex";
const appIntentsExtensionPoint = "com.apple.appintents-extension";
const reverseDnsIdentifier = /^[A-Za-z][A-Za-z0-9-]*(?:\.[A-Za-z][A-Za-z0-9-]*)+$/u;

function run(command, args, options = {}) {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(command, args, { stdio: "inherit", ...options });
    child.once("error", rejectRun);
    child.once("exit", (code, signal) => {
      if (code === 0) resolveRun();
      else rejectRun(new Error(`${command} exited with ${signal ?? code ?? "unknown status"}.`));
    });
  });
}

function capture(command, args, options = {}) {
  return new Promise((resolveCapture, rejectCapture) => {
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"], ...options });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => (stdout += chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk) => (stderr += chunk));
    child.once("error", rejectCapture);
    child.once("exit", (code, signal) => {
      if (code === 0) resolveCapture({ stdout, stderr });
      else rejectCapture(new Error(`${command} exited with ${signal ?? code ?? "unknown status"}.`));
    });
  });
}

export function resolveXcodeArchitecture(architecture) {
  switch (architecture) {
    case "arm64":
      return { archs: "arm64", onlyActiveArch: "YES" };
    case "x64":
      return { archs: "x86_64", onlyActiveArch: "YES" };
    case "universal":
      return { archs: "arm64 x86_64", onlyActiveArch: "NO" };
    default:
      throw new Error(`Unsupported macOS App Intents architecture: ${String(architecture)}.`);
  }
}

/** The actions and Siri phrases the extension must declare (specs/shortcuts-app-intents-extension.md). */
export const REQUIRED_APP_INTENT_ACTIONS = Object.freeze([
  "AskOrvletIntent",
  "OpenOrvletTaskIntent",
  "RunOrvletAgentIntent",
  "SearchOrvletTasksIntent",
  "SearchKnowledgeIntent",
  "StartDictationIntent",
]);

/** Check Xcode's extracted metadata (`Metadata.appintents/extract.actionsdata`) for every action and App Shortcut. */
export function validateAppIntentsMetadata(actionsData) {
  const actions = Object.keys(actionsData?.actions ?? {});
  const missing = REQUIRED_APP_INTENT_ACTIONS.filter((name) => !actions.includes(name));
  if (missing.length > 0) {
    throw new Error(`The App Intents metadata is missing actions: ${missing.join(", ")}.`);
  }
  const shortcuts = Array.isArray(actionsData?.autoShortcuts) ? actionsData.autoShortcuts : [];
  const withShortcut = new Set(shortcuts.map((shortcut) => shortcut?.actionIdentifier));
  const withoutShortcut = REQUIRED_APP_INTENT_ACTIONS.filter((name) => !withShortcut.has(name));
  if (withoutShortcut.length > 0) {
    throw new Error(`The App Intents metadata has no App Shortcut (Siri phrase) for: ${withoutShortcut.join(", ")}.`);
  }
  return { actions: [...actions].sort(), appShortcuts: shortcuts.length };
}

async function assertAppIntentsMetadata(extensionPath) {
  const actionsDataPath = join(extensionPath, "Contents", "Resources", "Metadata.appintents", "extract.actionsdata");
  let actionsData;
  try {
    actionsData = JSON.parse(await readFile(actionsDataPath, "utf8"));
  } catch {
    throw new Error("Xcode did not emit App Intents metadata in the extension bundle.");
  }
  return validateAppIntentsMetadata(actionsData);
}

async function plutilValue(plistPath, keyPath) {
  const { stdout } = await capture("/usr/bin/plutil", ["-extract", keyPath, "raw", "-o", "-", plistPath]);
  return stdout.trim();
}

/** xcodebuild arguments for the extension; a scheme build so the local Swift package resolves offline. */
export function createXcodebuildArguments({ arch, bundleIdentifier, marketingVersion, buildVersion, derivedDataPath }) {
  if (!reverseDnsIdentifier.test(bundleIdentifier)) throw new Error("The App Intents extension bundle identifier is invalid.");
  const versionPattern = /^[0-9]+(?:\.[0-9]+){0,3}$/u;
  if (!versionPattern.test(marketingVersion) || !versionPattern.test(buildVersion)) {
    throw new Error("The host app version is not a plain dotted version.");
  }
  const { archs, onlyActiveArch } = resolveXcodeArchitecture(arch);
  return [
    "-project", projectPath,
    "-scheme", "OrvletAppIntentsExtension",
    "-configuration", "Release",
    "-destination", "generic/platform=macOS",
    "-derivedDataPath", derivedDataPath,
    "-disableAutomaticPackageResolution",
    "-skipPackagePluginValidation",
    "build",
    `ARCHS=${archs}`,
    `ONLY_ACTIVE_ARCH=${onlyActiveArch}`,
    `PRODUCT_BUNDLE_IDENTIFIER=${bundleIdentifier}`,
    `MARKETING_VERSION=${marketingVersion}`,
    `CURRENT_PROJECT_VERSION=${buildVersion}`,
    "ENABLE_APP_INTENTS_METADATA_GENERATION=YES",
    "CODE_SIGNING_ALLOWED=NO",
    "CODE_SIGNING_REQUIRED=NO",
  ];
}

/** Build the local Swift package as an unsigned .appex and copy it into `Contents/Extensions` (ExtensionKit). */
export async function buildAndEmbedShortcutsExtension({ appOutDir, productFilename, arch, xcodebuildPath = "/usr/bin/xcodebuild" }) {
  if (process.platform !== "darwin") throw new Error("The App Intents extension can only be built on macOS.");
  const appPath = join(appOutDir, `${productFilename}.app`);
  const hostInfoPlist = join(appPath, "Contents", "Info.plist");
  const appId = await plutilValue(hostInfoPlist, "CFBundleIdentifier");
  if (!reverseDnsIdentifier.test(appId)) throw new Error("The desktop bundle identifier is invalid.");
  const marketingVersion = await plutilValue(hostInfoPlist, "CFBundleShortVersionString");
  const buildVersion = await plutilValue(hostInfoPlist, "CFBundleVersion");
  const embeddedExtensions = join(appPath, "Contents", "Extensions");
  const extensionPath = join(embeddedExtensions, extensionBundleName);
  const bundleIdentifier = `${appId}.appintents`;
  const staging = await mkdtemp(join(tmpdir(), "orvlet-app-intents-"));
  const derivedDataPath = join(staging, "DerivedData");
  try {
    await run(xcodebuildPath, createXcodebuildArguments({ arch, bundleIdentifier, marketingVersion, buildVersion, derivedDataPath }), { cwd: shortcutsRoot });

    const builtExtension = join(derivedDataPath, "Build", "Products", "Release", extensionProductName);
    const infoPlist = join(builtExtension, "Contents", "Info.plist");
    const actualIdentifier = await plutilValue(infoPlist, "CFBundleIdentifier");
    const extensionPoint = await plutilValue(infoPlist, "EXAppExtensionAttributes.EXExtensionPointIdentifier");
    const packageType = await plutilValue(infoPlist, "CFBundlePackageType");
    if (actualIdentifier !== bundleIdentifier || extensionPoint !== appIntentsExtensionPoint || packageType !== "XPC!") {
      throw new Error("Xcode produced an App Intents extension with unexpected bundle metadata.");
    }
    const metadata = await assertAppIntentsMetadata(builtExtension);
    // Xcode leaves source and object paths in the debug map even for Release builds.
    await run("/usr/bin/strip", ["-S", join(builtExtension, "Contents", "MacOS", "OrvletAppIntentsExtension")]);

    await mkdir(embeddedExtensions, { recursive: true });
    let existing = false;
    try {
      existing = await plutilValue(join(extensionPath, "Contents", "Info.plist"), "CFBundleIdentifier") === bundleIdentifier;
    } catch {
      if (await readdir(embeddedExtensions).then((entries) => entries.includes(extensionBundleName)).catch(() => false)) {
        throw new Error("Refusing to replace a different Contents/Extensions bundle with the App Intents extension.");
      }
    }
    if (existing) await rm(extensionPath, { recursive: true, force: true });
    await cp(builtExtension, extensionPath, { recursive: true, errorOnExist: true, force: false });
    return { appPath, extensionPath, bundleIdentifier, metadata };
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

export function parseHostSigningIdentity(signatureDetails) {
  const output = typeof signatureDetails === "string"
    ? signatureDetails
    : `${signatureDetails.stdout ?? ""}\n${signatureDetails.stderr ?? ""}`;
  const teamIdentifier = /^TeamIdentifier=([^\r\n]+)$/mu.exec(output)?.[1]?.trim();
  const authority = /^Authority=([^\r\n]+)$/mu.exec(output)?.[1]?.trim();
  const adHoc = /(?:^|\n)Signature=adhoc(?:\r?\n|$)/u.test(output);
  if (adHoc) return { identity: "-", runtime: /\(runtime\)/u.test(output), timestamp: false };
  if (!teamIdentifier || !/^[A-Za-z0-9]{6,32}$/u.test(teamIdentifier) || !authority || !authority.endsWith(`(${teamIdentifier})`)) {
    throw new Error("The signed Orvlet app does not expose a reusable signing team identity.");
  }
  return { identity: authority, runtime: /\(runtime\)/u.test(output), timestamp: true };
}

/** Sign the embedded Contents/Extensions extension with the exact identity already used for the host app, then re-seal the app. */
export async function signEmbeddedShortcutsExtension({ appOutDir, productFilename }) {
  const appPath = join(appOutDir, `${productFilename}.app`);
  const extensionPath = join(appPath, "Contents", "Extensions", extensionBundleName);
  const extensionInfoPlist = join(extensionPath, "Contents", "Info.plist");
  let present = false;
  try {
    present = await plutilValue(extensionInfoPlist, "EXAppExtensionAttributes.EXExtensionPointIdentifier") === appIntentsExtensionPoint;
  } catch {
    return false;
  }
  if (!present) return false;

  const signature = await capture("/usr/bin/codesign", ["-dv", "--verbose=4", appPath]);
  const signing = parseHostSigningIdentity(signature);
  const extensionEntitlements = join(shortcutsRoot, "Extension", "OrvletAppIntents.entitlements");
  const extensionArgs = ["--force", "--sign", signing.identity];
  if (signing.runtime) extensionArgs.push("--options", "runtime");
  if (signing.timestamp) extensionArgs.push("--timestamp");
  extensionArgs.push("--entitlements", extensionEntitlements, extensionPath);
  await run("/usr/bin/codesign", extensionArgs);
  await run("/usr/bin/codesign", ["--verify", "--strict", extensionPath]);

  const appArgs = ["--force", "--sign", signing.identity, "--preserve-metadata=identifier,entitlements,flags,runtime,requirements"];
  if (signing.timestamp) appArgs.push("--timestamp");
  appArgs.push(appPath);
  await run("/usr/bin/codesign", appArgs);
  await run("/usr/bin/codesign", ["--verify", "--deep", "--strict", appPath]);
  return true;
}

/**
 * electron-builder `afterSign` step (macOS): runs only after the app was signed (ad-hoc preview or
 * the release identity), embeds the App Intents extension and signs it with that same identity.
 * `ORVLET_APP_INTENTS_EXTENSION=0` skips it explicitly (for example on a Mac without Xcode).
 */
export function resolveShortcutsExtensionStep({ electronPlatformName, env = process.env }) {
  if (electronPlatformName !== "darwin") return { embed: false, reason: "not a macOS Developer ID or ad-hoc build" };
  const flag = env.ORVLET_APP_INTENTS_EXTENSION?.trim() ?? "";
  if (!["", "0", "1"].includes(flag)) throw new Error("ORVLET_APP_INTENTS_EXTENSION must be 1 or 0");
  if (flag === "0") return { embed: false, reason: "ORVLET_APP_INTENTS_EXTENSION=0" };
  return { embed: true, reason: null };
}

export async function embedAndSignShortcutsExtension({ appOutDir, productFilename, arch, electronPlatformName, env = process.env }) {
  const step = resolveShortcutsExtensionStep({ electronPlatformName, env });
  if (!step.embed) {
    console.log(`[afterSign] App Intents extension not embedded: ${step.reason}.`);
    return null;
  }
  const embedded = await buildAndEmbedShortcutsExtension({ appOutDir, productFilename, arch });
  const signed = await signEmbeddedShortcutsExtension({ appOutDir, productFilename });
  if (!signed) throw new Error("The App Intents extension was embedded but not signed.");
  console.log(`[afterSign] App Intents extension ${embedded.bundleIdentifier} embedded and signed (${embedded.metadata.actions.length} actions, ${embedded.metadata.appShortcuts} App Shortcuts).`);
  return embedded;
}

/** Electron's arch enum (electron-builder `Arch`) to the names the Xcode mapping accepts. */
export function electronBuilderArchName(arch) {
  switch (arch) {
    case 1:
      return "x64";
    case 3:
      return "arm64";
    case 4:
      return "universal";
    default:
      if (typeof arch === "string") return arch;
      throw new Error(`Unsupported macOS App Intents architecture: ${String(arch)}.`);
  }
}
