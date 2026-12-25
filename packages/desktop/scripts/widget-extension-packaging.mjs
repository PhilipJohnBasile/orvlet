// macOS widgets packaging (specs/macos-widgets.md, "Packaging"). Builds the WidgetKit extension
// from packages/desktop/native/widgets with swiftc for the app-extension API surface, and as an
// electron-builder `afterSign` step embeds it in `<App>.app/Contents/PlugIns/OrvletWidgets.appex`,
// records the app group in `Contents/Resources/widget-app-group.txt` (where Main's snapshot writer
// reads it), signs the extension with the identity the app was just signed with plus its sandbox
// and app-group entitlements, adds the same group to the app's own entitlements, and re-seals the
// app. Without a configured app group nothing is embedded: choosing the team's group is an owner
// step (`widgetAppGroup` in desktop-product-identity.mjs, or ORVLET_WIDGET_APP_GROUP).
// Nothing here touches /Applications or registers anything with the system.
import { execFile } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { parseHostSigningIdentity } from "./shortcuts-app-intents-packaging.mjs";

const execFileAsync = promisify(execFile);
const scriptDirectory = dirname(fileURLToPath(import.meta.url));
const widgetsRoot = resolve(scriptDirectory, "..", "native", "widgets");
export const WIDGET_EXTENSION_BUNDLE_NAME = "OrvletWidgets.appex";
export const WIDGET_APP_GROUP_RESOURCE = "widget-app-group.txt";
const WIDGET_EXTENSION_POINT = "com.apple.widgetkit-extension";
const APP_GROUPS_KEY = "com.apple.security.application-groups";

const run = async (command, args, options = {}) =>
  (await execFileAsync(command, args, { maxBuffer: 16 * 1024 * 1024, ...options })).stdout;

/** `<TEAMID>.<reverse-dns>` or `group.<reverse-dns>`, the same rule Main's writer applies. */
export function isWidgetAppGroup(value) {
  return typeof value === "string" && /^(?:[A-Z0-9]{10}\.|group\.)[A-Za-z0-9.-]{3,120}$/u.test(value);
}

function fillTemplate(text, { bundleId, version, build, appGroup }) {
  return text
    .replaceAll("$(PRODUCT_BUNDLE_IDENTIFIER)", bundleId)
    .replaceAll("$(MARKETING_VERSION)", version)
    .replaceAll("$(CURRENT_PROJECT_VERSION)", build)
    .replaceAll("$(ORVLET_WIDGET_APP_GROUP)", appGroup);
}

/** The extension's entitlements (App Sandbox and the app group only), filled for `appGroup`. */
export async function widgetExtensionEntitlements(appGroup) {
  if (!isWidgetAppGroup(appGroup)) throw new Error("Not an app group identifier");
  return fillTemplate(await readFile(join(widgetsRoot, "Extension", "OrvletWidgets.entitlements"), "utf8"), {
    bundleId: "",
    version: "",
    build: "",
    appGroup,
  });
}

/** Compiles the unsigned `OrvletWidgets.appex` into `out` and checks its Info.plist. */
export async function buildWidgetExtension({ out, bundleId, appGroup, version = "1.0.0", build = "1", arch = process.arch }) {
  if (!/^[A-Za-z0-9.-]+\.widgets$/u.test(bundleId ?? "")) throw new Error("The bundle identifier must end in .widgets");
  if (!isWidgetAppGroup(appGroup)) throw new Error("Not an app group identifier");
  const appex = join(resolve(out), WIDGET_EXTENSION_BUNDLE_NAME);
  await rm(appex, { recursive: true, force: true });
  await mkdir(join(appex, "Contents", "MacOS"), { recursive: true });
  const sdk = (await run("xcrun", ["--sdk", "macosx", "--show-sdk-path"])).trim();
  const coreDirectory = join(widgetsRoot, "Sources", "OrvletWidgetsCore");
  const sources = [
    ...(await readdir(coreDirectory)).filter((name) => name.endsWith(".swift")).map((name) => join(coreDirectory, name)),
    join(widgetsRoot, "Extension", "OrvletWidgetsExtension.swift"),
  ];
  const swiftArch = arch === "x64" ? "x86_64" : arch === "arm64" ? "arm64" : null;
  if (!swiftArch) throw new Error(`Unsupported widget extension architecture: ${String(arch)}`);
  const buildDirectory = await mkdtemp(join(tmpdir(), "orvlet-widget-build-"));
  try {
    const target = `${swiftArch}-apple-macos14.0`;
    const binary = join(buildDirectory, "OrvletWidgets");
    const protocols = join(buildDirectory, "protocols.json");
    const sourceList = join(buildDirectory, "sources.txt");
    const constants = join(buildDirectory, "constants.txt");
    await Promise.all([
      writeFile(protocols, JSON.stringify(["AppIntent", "WidgetConfigurationIntent"])),
      writeFile(sourceList, `${sources.join("\n")}\n`),
      writeFile(constants, `${binary}.swiftconstvalues\n`),
    ]);
    await run("xcrun", [
      "swiftc", "-parse-as-library", "-whole-module-optimization", "-O", "-application-extension",
      "-sdk", sdk, "-target", target, "-module-name", "OrvletWidgets",
      "-emit-const-values", "-Xfrontend", "-const-gather-protocols-list", "-Xfrontend", protocols,
      ...sources, "-o", binary,
    ]);
    const processor = (await run("xcrun", ["--find", "appintentsmetadataprocessor"])).trim();
    const xcodeVersion = (await run("xcodebuild", ["-version"])).match(/^Build version (\S+)$/mu)?.[1];
    if (!xcodeVersion) throw new Error("Could not determine the Xcode build version for WidgetKit metadata.");
    const resources = join(appex, "Contents", "Resources");
    await mkdir(resources, { recursive: true });
    await run(processor, [
      "--output", resources, "--toolchain-dir", dirname(dirname(processor)), "--module-name", "OrvletWidgets",
      "--sdk-root", sdk, "--xcode-version", xcodeVersion, "--platform-family", "macOS",
      "--deployment-target", "14.0", "--target-triple", target, "--source-file-list", sourceList,
      "--swift-const-vals-list", constants,
    ]);
    const metadata = JSON.parse(await readFile(join(resources, "Metadata.appintents", "extract.actionsdata"), "utf8"));
    if (!metadata.actions?.OpenOrvletQuickEntry || !metadata.actions?.OrvletWidgetConfiguration) {
      throw new Error("WidgetKit metadata is missing the widget configuration or Quick Entry action.");
    }
    await cp(binary, join(appex, "Contents", "MacOS", "OrvletWidgets"));
  } finally {
    await rm(buildDirectory, { recursive: true, force: true });
  }
  const plistPath = join(appex, "Contents", "Info.plist");
  await writeFile(plistPath, fillTemplate(await readFile(join(widgetsRoot, "Extension", "Info.plist"), "utf8"), { bundleId, version, build, appGroup }));
  await run("plutil", ["-lint", plistPath]);
  const plist = JSON.parse(await run("plutil", ["-convert", "json", "-o", "-", plistPath]));
  if (plist.CFBundleIdentifier !== bundleId || plist.CFBundlePackageType !== "XPC!") throw new Error("Unexpected Info.plist");
  if (plist.NSExtension?.NSExtensionPointIdentifier !== WIDGET_EXTENSION_POINT) throw new Error("Not a WidgetKit extension point");
  if (plist.OrvletWidgetAppGroup !== appGroup) throw new Error("The app group is not set");
  return { appex, bundleId, appGroup, arch: swiftArch };
}

/**
 * Whether the afterSign step embeds the extension: macOS only, an explicit `ORVLET_WIDGET_EXTENSION=0`
 * skips it, and it needs an app group (env first, then the product identity's `widgetAppGroup`).
 */
export function resolveWidgetExtensionStep({ electronPlatformName, env = process.env, configuredAppGroup = null }) {
  if (electronPlatformName !== "darwin") return { embed: false, reason: "not a macOS build", appGroup: null };
  const flag = env.ORVLET_WIDGET_EXTENSION?.trim() ?? "";
  if (!["", "0", "1"].includes(flag)) throw new Error("ORVLET_WIDGET_EXTENSION must be 1 or 0");
  if (flag === "0") return { embed: false, reason: "ORVLET_WIDGET_EXTENSION=0", appGroup: null };
  const appGroup = env.ORVLET_WIDGET_APP_GROUP?.trim() || configuredAppGroup || null;
  if (!appGroup) {
    return {
      embed: false,
      reason: "no widget app group is configured (owner step: set widgetAppGroup in desktop-product-identity.mjs)",
      appGroup: null,
    };
  }
  if (!isWidgetAppGroup(appGroup)) throw new Error(`Invalid widget app group: ${appGroup}`);
  return { embed: true, reason: null, appGroup };
}

async function plistValue(plistPath, keyPath) {
  return (await run("/usr/bin/plutil", ["-extract", keyPath, "raw", "-o", "-", plistPath])).trim();
}

/** The app's current entitlements plus `appGroup` in its application groups, as plist XML. */
export function mergeAppGroupEntitlements(currentXml, appGroup) {
  const xml = currentXml.trim();
  if (!xml) {
    return `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0">\n<dict>\n\t<key>${APP_GROUPS_KEY}</key>\n\t<array>\n\t\t<string>${appGroup}</string>\n\t</array>\n</dict>\n</plist>\n`;
  }
  const keyIndex = xml.indexOf(`<key>${APP_GROUPS_KEY}</key>`);
  if (keyIndex >= 0) {
    const arrayEnd = xml.indexOf("</array>", keyIndex);
    const arrayText = xml.slice(keyIndex, arrayEnd);
    if (arrayText.includes(`<string>${appGroup}</string>`)) return `${xml}\n`;
    return `${xml.slice(0, arrayEnd)}\t\t<string>${appGroup}</string>\n\t${xml.slice(arrayEnd)}\n`;
  }
  const dictEnd = xml.lastIndexOf("</dict>");
  if (dictEnd < 0) throw new Error("The app's entitlements are not a plist dictionary");
  return `${xml.slice(0, dictEnd)}\t<key>${APP_GROUPS_KEY}</key>\n\t<array>\n\t\t<string>${appGroup}</string>\n\t</array>\n${xml.slice(dictEnd)}\n`;
}

/**
 * Embeds and signs the widget extension into an already signed `<productFilename>.app`, then
 * re-seals the app with the same identity. Refuses to replace a different PlugIns bundle.
 */
export async function embedAndSignWidgetExtension({ appOutDir, productFilename, arch = process.arch, appGroup }) {
  if (process.platform !== "darwin") throw new Error("The widget extension can only be built on macOS.");
  if (!isWidgetAppGroup(appGroup)) throw new Error("Not an app group identifier");
  const appPath = join(appOutDir, `${productFilename}.app`);
  const hostPlist = join(appPath, "Contents", "Info.plist");
  const appId = await plistValue(hostPlist, "CFBundleIdentifier");
  const version = await plistValue(hostPlist, "CFBundleShortVersionString");
  const build = await plistValue(hostPlist, "CFBundleVersion");
  const bundleId = `${appId}.widgets`;
  const plugIns = join(appPath, "Contents", "PlugIns");
  const extensionPath = join(plugIns, WIDGET_EXTENSION_BUNDLE_NAME);
  const staging = await mkdtemp(join(tmpdir(), "orvlet-widgets-"));
  try {
    const built = await buildWidgetExtension({ out: staging, bundleId, appGroup, version, build, arch });
    await mkdir(plugIns, { recursive: true });
    let existingId = null;
    try {
      existingId = await plistValue(join(extensionPath, "Contents", "Info.plist"), "CFBundleIdentifier");
    } catch {
      if ((await readdir(plugIns)).includes(WIDGET_EXTENSION_BUNDLE_NAME)) {
        throw new Error("Refusing to replace a different PlugIns bundle with the widget extension.");
      }
    }
    if (existingId !== null && existingId !== bundleId) {
      throw new Error("Refusing to replace a different PlugIns bundle with the widget extension.");
    }
    await rm(extensionPath, { recursive: true, force: true });
    await cp(built.appex, extensionPath, { recursive: true, errorOnExist: true, force: false });
    await writeFile(join(appPath, "Contents", "Resources", WIDGET_APP_GROUP_RESOURCE), `${appGroup}\n`);

    const details = await execFileAsync("/usr/bin/codesign", ["-dv", "--verbose=4", appPath]);
    const signing = parseHostSigningIdentity(details);
    const extensionEntitlements = join(staging, "OrvletWidgets.entitlements");
    await writeFile(extensionEntitlements, await widgetExtensionEntitlements(appGroup));
    const extensionArgs = ["--force", "--sign", signing.identity, "--options", "runtime"];
    if (signing.timestamp) extensionArgs.push("--timestamp");
    extensionArgs.push("--entitlements", extensionEntitlements, extensionPath);
    await run("/usr/bin/codesign", extensionArgs);
    await run("/usr/bin/codesign", ["--verify", "--strict", extensionPath]);

    // The app writes the snapshot into the group container, so it carries the group too.
    const currentEntitlements = await run("/usr/bin/codesign", ["-d", "--entitlements", "-", "--xml", appPath]).catch(() => "");
    const appEntitlements = join(staging, "Orvlet.entitlements");
    await writeFile(appEntitlements, mergeAppGroupEntitlements(currentEntitlements, appGroup));
    await run("/usr/bin/plutil", ["-lint", appEntitlements]);
    const appArgs = ["--force", "--sign", signing.identity, "--preserve-metadata=identifier,flags,runtime,requirements"];
    if (signing.runtime) appArgs.push("--options", "runtime");
    if (signing.timestamp) appArgs.push("--timestamp");
    appArgs.push("--entitlements", appEntitlements, appPath);
    await run("/usr/bin/codesign", appArgs);
    await run("/usr/bin/codesign", ["--verify", "--deep", "--strict", appPath]);
    return { appPath, extensionPath, bundleId, appGroup, identity: signing.identity === "-" ? "ad hoc" : signing.identity };
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

/** electron-builder `afterSign`: embeds the widgets when an app group is configured; logs why not otherwise. */
export async function embedWidgetExtensionAfterSign({ appOutDir, productFilename, arch, electronPlatformName, configuredAppGroup, env = process.env }) {
  const step = resolveWidgetExtensionStep({ electronPlatformName, env, configuredAppGroup });
  if (!step.embed) {
    console.log(`[afterSign] Widget extension not embedded: ${step.reason}.`);
    return null;
  }
  const embedded = await embedAndSignWidgetExtension({ appOutDir, productFilename, arch, appGroup: step.appGroup });
  console.log(`[afterSign] Widget extension ${embedded.bundleId} embedded and signed (${embedded.identity}, group ${embedded.appGroup}).`);
  return embedded;
}
