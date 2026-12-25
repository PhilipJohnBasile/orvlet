#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { access, cp, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { stageOfficialGuidePlugin } from "../apps/orvlet-cli/packages/cli/scripts/sea-official-plugin-assets.mjs";
import { patchNodePtyPrebuilds } from "./orvlet-distribution/assets.mjs";
import { BUILD_ONLY_RUNTIME_EXCLUDES, shouldPruneStagedPackagePath } from "./audit-orvlet-mac-bundle.mjs";
import {
  NOTIFICATION_SOUND_RESOURCE_FILES,
  ORVLET_MAC_BUNDLE_ID,
  ORVLET_MAC_MINIMUM_MACOS,
  buildDeploymentFloorComparison,
  buildInfoPlist,
  readElectronMinimumMacOS,
} from "./qualify-orvlet-mac.mjs";

export {
  BUILD_ONLY_RUNTIME_EXCLUDES,
  NOTIFICATION_SOUND_RESOURCE_FILES,
  ORVLET_MAC_BUNDLE_ID,
  ORVLET_MAC_MINIMUM_MACOS,
  buildInfoPlist,
  readElectronMinimumMacOS,
  shouldPruneStagedPackagePath,
};

const root = resolve(import.meta.dirname, "..");
const swiftPackage = join(root, "apps/orvlet-mac");
const out = join(swiftPackage, "dist");
const appName = "OrvletMac.app";
const signIdentity = process.env.ORVLET_MAC_SIGN_IDENTITY?.trim() || "-";
const appIconSourcePath = join(root, "packages/desktop/build/icon.icns");
export const RELEASE_MANIFEST_FILENAME = "orvlet-mac-release-manifest.json";
/** Minimal hardened-runtime entitlements (<dict/>: no JIT, no unsigned executable memory, no TCC). */
export const HOST_ENTITLEMENTS_PATH = join(root, "packages/desktop/build/entitlements.native-helper.plist");
/** Scoped hardened-runtime entitlements for orvlet-voice (audio-input only: no JIT, no unsigned RX). */
export const VOICE_ENTITLEMENTS_PATH = join(root, "packages/desktop/build/entitlements.voice.plist");
/** V8 JIT entitlements applied exclusively to the staged Node runtime binary when `--with-runtime` is used. */
export const NODE_RUNTIME_ENTITLEMENTS_PATH = join(root, "packages/desktop/build/entitlements.mac.inherit.plist");
/** Signed native helpers optionally staged into Contents/Resources/helpers/ via `--with-helpers` (never JIT). */
export const ORVLET_MAC_HELPER_SPECS = Object.freeze([
  { name: "orvlet-device-owner-auth", relativeSource: "packages/desktop/resources/device-owner-auth/orvlet-device-owner-auth", entitlementKind: "host" },
  { name: "orvlet-mac-kit", relativeSource: "packages/desktop/resources/mac-kit/orvlet-mac-kit", entitlementKind: "host" },
  { name: "orvlet-pdf-text", relativeSource: "packages/desktop/resources/pdf-text/orvlet-pdf-text", entitlementKind: "host" },
  { name: "orvlet-spotlight", relativeSource: "packages/desktop/resources/spotlight/orvlet-spotlight", entitlementKind: "host" },
  { name: "orvlet-voice", relativeSource: "packages/desktop/resources/voice/orvlet-voice", entitlementKind: "voice" },
]);

export function parseBuildArgs(argv = process.argv.slice(2)) {
  const parsed = { help: false, withRuntime: false, withHelpers: false, stageReleaseDir: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help") parsed.help = true;
    else if (arg === "--with-runtime") parsed.withRuntime = true;
    else if (arg === "--with-helpers") parsed.withHelpers = true;
    else if (arg === "--stage-release" || arg.startsWith("--stage-release=")) {
      const value = arg.startsWith("--stage-release=") ? arg.slice("--stage-release=".length) : argv[++i];
      if (!value || value.startsWith("--")) throw new Error("--stage-release requires a destination directory.");
      parsed.stageReleaseDir = value;
    } else throw new Error(`Unknown build option: ${arg}`);
  }
  return parsed;
}

export function planNotificationSoundStaging(resourcesDir, repoRoot = root) {
  const soundsSourceDir = join(repoRoot, "packages/ui/src/assets/notification-sounds");
  return NOTIFICATION_SOUND_RESOURCE_FILES.map((file) => ({
    file,
    source: join(soundsSourceDir, file),
    // macOS UNNotificationSound(named:) searches top-level Contents/Resources/, not a Sounds/ subfolder.
    destination: join(resourcesDir, file),
  }));
}

export function planNativeHelperStaging(resourcesDir, repoRoot = root) {
  return ORVLET_MAC_HELPER_SPECS.map((spec) => ({
    ...spec,
    source: join(repoRoot, spec.relativeSource),
    destination: join(resourcesDir, "helpers", spec.name),
    relativeDestination: `Contents/Resources/helpers/${spec.name}`,
    entitlementsPath: spec.entitlementKind === "voice" ? VOICE_ENTITLEMENTS_PATH : HOST_ENTITLEMENTS_PATH,
    jitAllowed: false,
  }));
}

export function buildCodesignArgs(target, { signIdentity: identity = signIdentity, entitlementKind = "host" } = {}) {
  const args = ["--force", "--sign", identity];
  if (identity !== "-") {
    args.push("--options", "runtime", "--timestamp");
    if (entitlementKind === "node-runtime") args.push("--entitlements", NODE_RUNTIME_ENTITLEMENTS_PATH);
    else if (entitlementKind === "voice") args.push("--entitlements", VOICE_ENTITLEMENTS_PATH);
    else if (entitlementKind === "host") args.push("--entitlements", HOST_ENTITLEMENTS_PATH);
    else throw new Error(`Unsupported entitlement kind: ${entitlementKind}`);
  }
  args.push(target);
  return args;
}

function codesignTarget(target, { entitlementKind = "host" } = {}) {
  run("/usr/bin/codesign", buildCodesignArgs(target, { signIdentity, entitlementKind }));
}

async function sha256File(filePath) {
  return createHash("sha256").update(await readFile(filePath)).digest("hex");
}

export async function stageNativeHelpers(resourcesDir, {
  repoRoot = root,
  sign = (target, opts) => codesignTarget(target, opts),
  verify = (target) => run("/usr/bin/codesign", ["--verify", "--strict", target]),
  checkLibraries = appleLibrariesOnly,
} = {}) {
  const plan = planNativeHelperStaging(resourcesDir, repoRoot);
  const helpersDir = join(resourcesDir, "helpers");
  const inventory = [];
  for (const item of plan) {
    const info = await stat(item.source).catch(() => null);
    if (!info?.isFile()) {
      inventory.push({
        name: item.name, status: "absent", relativePath: item.relativeDestination,
        entitlementKind: item.entitlementKind, jitAllowed: false, sha256: null, sizeBytes: null,
      });
      continue;
    }
    await mkdir(helpersDir, { recursive: true });
    await cp(item.source, item.destination, { dereference: true });
    checkLibraries(item.destination);
    sign(item.destination, { entitlementKind: item.entitlementKind });
    verify(item.destination);
    const stagedStat = await stat(item.destination);
    inventory.push({
      name: item.name, status: "staged", relativePath: item.relativeDestination,
      entitlementKind: item.entitlementKind, jitAllowed: false,
      sha256: await sha256File(item.destination), sizeBytes: stagedStat.size,
    });
  }
  return inventory;
}

export async function collectBundleFileDigests(bundleDir) {
  const files = [];
  async function walk(currentDir, prefix) {
    const entries = (await readdir(currentDir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const fullPath = join(currentDir, entry.name);
      const relPath = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) await walk(fullPath, relPath);
      else if (entry.isFile()) {
        const info = await stat(fullPath);
        files.push({ path: relPath, sha256: await sha256File(fullPath), sizeBytes: info.size });
      }
    }
  }
  await walk(bundleDir, "");
  files.sort((a, b) => a.path.localeCompare(b.path));
  const treeHash = createHash("sha256");
  for (const file of files) treeHash.update(`${file.path}\0${file.sha256}\n`);
  return { bundleTreeSha256: treeHash.digest("hex"), files };
}

export async function buildReleaseQualificationManifest({
  bundleDir, version, signIdentity: identity = signIdentity,
  withRuntime = false, withHelpers = false, helpers = [], repoRoot = root,
}) {
  const plistText = await readFile(join(bundleDir, "Contents/Info.plist"), "utf8");
  const bundleIdentifier = plistText.match(/<key>CFBundleIdentifier<\/key>\s*<string>([^<]+)<\/string>/u)?.[1] ?? ORVLET_MAC_BUNDLE_ID;
  const lsMinimumSystemVersion = plistText.match(/<key>LSMinimumSystemVersion<\/key>\s*<string>([^<]+)<\/string>/u)?.[1] ?? ORVLET_MAC_MINIMUM_MACOS;
  const electronFloor = await readElectronMinimumMacOS(repoRoot);
  const hardenedRuntime = Boolean(identity && identity !== "-");
  return {
    schema: 1,
    product: "OrvletMac",
    bundleIdentifier,
    version,
    architecture: "darwin-arm64",
    lsMinimumSystemVersion,
    signing: {
      mode: hardenedRuntime ? "developer-id-hardened-runtime" : "ad-hoc",
      hardenedRuntime,
      hostEntitlements: "packages/desktop/build/entitlements.native-helper.plist",
      hostJitAllowed: false,
      nodeRuntimeStaged: Boolean(withRuntime),
      nodeRuntimeEntitlements: withRuntime ? "packages/desktop/build/entitlements.mac.inherit.plist" : null,
    },
    deploymentFloorComparison: buildDeploymentFloorComparison(lsMinimumSystemVersion, electronFloor),
    runtimeStaged: Boolean(withRuntime),
    helpersStaged: Boolean(withHelpers),
    helpers: [...helpers].sort((a, b) => a.name.localeCompare(b.name)),
    digests: await collectBundleFileDigests(bundleDir),
  };
}

export async function stageReleaseQualification(stageDir, options) {
  const manifest = await buildReleaseQualificationManifest(options);
  const resolvedDir = resolve(stageDir);
  await mkdir(resolvedDir, { recursive: true });
  const manifestPath = join(resolvedDir, RELEASE_MANIFEST_FILENAME);
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  return { manifestPath, manifest };
}

async function signNestedNativeBinaries(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const fullPath = join(directory, entry.name);
    if (entry.isDirectory()) await signNestedNativeBinaries(fullPath);
    else if (entry.isFile() && (entry.name.endsWith(".node") || entry.name === "spawn-helper")) {
      codesignTarget(fullPath, { entitlementKind: "host" });
    }
  }
}

function run(command, args, capture = false) {
  return execFileSync(command, args, { cwd: swiftPackage, encoding: "utf8", stdio: capture ? "pipe" : "inherit" })?.trim();
}

function appleLibrariesOnly(binary) {
  const libraries = run("/usr/bin/otool", ["-arch", "arm64", "-L", binary], true);
  for (const line of libraries.split("\n").slice(1)) {
    const library = line.trim().split(" (compatibility version")[0];
    if (!library.startsWith("/System/Library/") && !library.startsWith("/usr/lib/")) {
      throw new Error(`Unexpected non-system library: ${library}`);
    }
  }
}

function minimumMacOS(binary) {
  const loadCommands = run("/usr/bin/otool", ["-arch", "arm64", "-l", binary], true);
  return loadCommands.match(/\bcmd LC_BUILD_VERSION\s+cmdsize \d+\s+platform \S+\s+minos (\S+)/)?.[1];
}

async function readManifest(path) {
  return JSON.parse(await readFile(path, "utf8"));
}

async function resolveDependency(requireFromParent, name) {
  try {
    return requireFromParent.resolve(`${name}/package.json`);
  } catch (error) {
    if (error.code !== "ERR_PACKAGE_PATH_NOT_EXPORTED") throw error;
    for (let dir = dirname(requireFromParent.resolve(name)); dir !== dirname(dir); dir = dirname(dir)) {
      const candidate = join(dir, "package.json");
      const manifest = await readManifest(candidate).catch(() => undefined);
      if (manifest?.name === name) return candidate;
    }
    throw error;
  }
}

async function stageDependencies(destination, manifest, names) {
  const visited = new Map();
  async function copyPackage(name, requireFromParent, optional = false) {
    if (BUILD_ONLY_RUNTIME_EXCLUDES.has(name)) return;
    let path;
    try {
      path = await resolveDependency(requireFromParent, name);
    } catch (error) {
      if (optional && error.code === "MODULE_NOT_FOUND") return;
      throw error;
    }
    const dependency = await readManifest(path);
    if (optional && (dependency.os?.includes("!darwin") || dependency.cpu?.includes("!arm64")
      || (dependency.os?.some((os) => !os.startsWith("!")) && !dependency.os.includes("darwin"))
      || (dependency.cpu?.some((cpu) => !cpu.startsWith("!")) && !dependency.cpu.includes("arm64")))) return;
    if (visited.has(name)) {
      if (visited.get(name) !== path) throw new Error(`Conflicting runtime versions of ${name}`);
      return;
    }
    visited.set(name, path);
    const source = dirname(path);
    await cp(source, join(destination, "node_modules", name), {
      recursive: true,
      dereference: true,
      filter: (item) => {
        if (item === source) return true;
        const parts = item.slice(source.length + 1).split("/");
        return !shouldPruneStagedPackagePath(name, parts);
      },
    });
    const requireFromPackage = createRequire(path);
    const optionalNames = new Set(Object.keys(dependency.optionalDependencies ?? {}));
    for (const child of Object.keys({ ...dependency.dependencies, ...dependency.optionalDependencies })) {
      await copyPackage(child, requireFromPackage, optionalNames.has(child));
    }
  }
  const requireFromManifest = createRequire(manifest);
  for (const name of names) await copyPackage(name, requireFromManifest);
}

export async function stageMacAgentBundle(resources, cliRoot = join(root, "apps/orvlet-cli")) {
  const agentDist = join(cliRoot, "packages/cli/dist");
  const destination = join(resources, "agent");
  await mkdir(destination, { recursive: true });
  for (const name of ["orvlet.cjs", "provider"]) {
    await cp(join(agentDist, name), join(destination, name), { recursive: true });
  }
  // MAC-22: Stage one canonical THIRD-PARTY-NOTICES.md at Contents/Resources/ rather than 3 duplicates.
  await cp(join(agentDist, "THIRD-PARTY-NOTICES.md"), join(resources, "THIRD-PARTY-NOTICES.md"));
  await stageOfficialGuidePlugin(cliRoot, destination);
}

async function stageRuntime(resources) {
  const nodeVersion = process.versions.node;
  const pin = (await readFile(join(root, ".nvmrc"), "utf8")).trim().replace(/^v/, "");
  if (process.arch !== "arm64" || nodeVersion !== pin) throw new Error(`Runtime staging requires the checkout's arm64 Node ${pin}.`);
  const web = join(root, "packages/web/dist");
  const server = join(root, "packages/server/dist");
  const agent = join(root, "apps/orvlet-cli/packages/cli/dist");
  for (const path of [
    join(web, "index.html"), join(server, "entry-http.js"), join(agent, "orvlet.cjs"),
    join(agent, "provider/orvlet-builtin.json"), join(agent, "THIRD-PARTY-NOTICES.md"),
  ]) {
    await access(path).catch(() => { throw new Error(`Build the local runtime assets first. Missing ${path}`); });
  }
  await cp(web, join(resources, "web"), {
    recursive: true,
    filter: (file) => !file.endsWith(".map") && file !== join(web, "THIRD-PARTY-NOTICES.md"),
  });
  const availableServerFiles = new Set(await readdir(server));
  const reachableServerFiles = new Set(["entry-http.js"]);
  const serverQueue = ["entry-http.js"];
  while (serverQueue.length > 0) {
    const content = await readFile(join(server, serverQueue.pop()), "utf8");
    for (const match of content.matchAll(/(?:from|import)\s*\(?["'](\.\/[^"'?#]+\.js)["']\)?/gu)) {
      const target = match[1].slice(2);
      if (availableServerFiles.has(target) && !reachableServerFiles.has(target)) { reachableServerFiles.add(target); serverQueue.push(target); }
    }
  }
  await cp(server, join(resources, "server"), {
    recursive: true,
    filter: (file) => file === server
      || (dirname(file) === server && reachableServerFiles.has(file.slice(server.length + 1))),
  });
  const agentResources = join(resources, "agent");
  await stageMacAgentBundle(resources);
  await writeFile(join(resources, "server/package.json"), '{"type":"module"}\n');
  await stageDependencies(resources, join(root, "packages/server/package.json"),
    ["@hono/node-server", "hono", "node-forge", "node-pty", "ssh2", "undici", "ws", "yaml", "yazl"]);
  await patchNodePtyPrebuilds(resources);
  const prebuilds = join(resources, "node_modules/node-pty/prebuilds");
  for (const name of await readdir(prebuilds)) { if (name !== "darwin-arm64") await rm(join(prebuilds, name), { recursive: true, force: true }); }
  await stageDependencies(agentResources, join(root, "apps/orvlet-cli/packages/cli/package.json"), ["playwright-core"]);
  await stageDependencies(agentResources, join(root, "apps/orvlet-cli/packages/adapters/package.json"), ["@ast-grep/napi", "koffi"]);
  await access(join(agentResources, "node_modules/koffi/build/koffi/darwin_arm64/koffi.node"));
  const bin = join(resources, "bin");
  const node = join(bin, "node");
  await mkdir(bin);
  const slices = run("/usr/bin/lipo", ["-archs", process.execPath], true).split(/\s+/);
  if (slices.length === 1 && slices[0] === "arm64") await cp(process.execPath, node, { dereference: true });
  else run("/usr/bin/lipo", [process.execPath, "-thin", "arm64", "-output", node]);
  appleLibrariesOnly(node);
  run("/usr/bin/strip", ["-x", node]);
  await signNestedNativeBinaries(resources);
  codesignTarget(node, { entitlementKind: "node-runtime" });
  await cp(join(root, `third-party/runtime/node-${pin}-LICENSE.txt`), join(bin, "NODE-LICENSE.txt"));
}

async function bytesAt(path) {
  const info = await stat(path);
  if (!info.isDirectory()) return info.size;
  let bytes = 0;
  for (const name of await readdir(path)) bytes += await bytesAt(join(path, name));
  return bytes;
}

const size = (bytes) => `${bytes.toLocaleString("en-US")} bytes (${(bytes / 1000).toFixed(3)} kB, ${(bytes / 1_000_000).toFixed(6)} MB)`;

async function main() {
  const options = parseBuildArgs(process.argv.slice(2));
  if (options.help) {
    console.log("Usage: node scripts/build-orvlet-mac-app.mjs [--with-runtime] [--with-helpers] [--stage-release <dir>]");
    console.log("Add --with-runtime to stage the built web, server and agent assets plus the local pinned Node runtime.");
    console.log("Add --with-helpers to stage available signed native helpers into Contents/Resources/helpers/ with minimal entitlements.");
    console.log("Add --stage-release <dir> to write a deterministic orvlet-mac-release-manifest.json for qualification.");
    return;
  }
  if (process.platform !== "darwin" || process.arch !== "arm64") throw new Error("OrvletMac is built on Apple Silicon macOS.");
  const buildArgs = ["build", "-c", "release", "-Xlinker", "-dead_strip"];
  run("swift", buildArgs);
  const release = join(run("swift", [...buildArgs, "--show-bin-path"], true), "OrvletMac");
  if (minimumMacOS(release) !== ORVLET_MAC_MINIMUM_MACOS) throw new Error(`Expected minimum macOS ${ORVLET_MAC_MINIMUM_MACOS} in the native executable.`);
  appleLibrariesOnly(release);
  const releaseSize = (await stat(release)).size;
  await mkdir(out, { recursive: true });
  const staging = await mkdtemp(join(out, ".orvlet-mac-"));
  try {
    const bundle = join(staging, appName);
    const contents = join(bundle, "Contents");
    const resources = join(contents, "Resources");
    const executable = join(contents, "MacOS/OrvletMac");
    await mkdir(dirname(executable), { recursive: true });
    await mkdir(resources, { recursive: true });
    await cp(release, executable);
    run("/usr/bin/strip", ["-x", executable]);
    await cp(appIconSourcePath, join(resources, "icon.icns"));
    for (const { source, destination } of planNotificationSoundStaging(resources)) await cp(source, destination);
    if (options.withRuntime) await stageRuntime(resources);
    const helpers = options.withHelpers ? await stageNativeHelpers(resources) : [];
    const version = (await readManifest(join(root, "package.json"))).version;
    if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error("Invalid Orvlet package version.");
    await writeFile(join(contents, "Info.plist"), buildInfoPlist(version));
    run("/usr/bin/plutil", ["-lint", join(contents, "Info.plist")]);
    codesignTarget(bundle, { entitlementKind: "host" });
    run("/usr/bin/codesign", ["--verify", "--deep", "--strict", bundle]);
    console.log(`Swift release executable: ${size(releaseSize)}`);
    console.log(`Stripped executable:      ${size(await bytesAt(executable))}`);
    for (const name of (await readdir(resources)).sort()) console.log(`Resources/${name}: ${size(await bytesAt(join(resources, name)))}`);
    console.log(`Bundle total:             ${size(await bytesAt(bundle))}`);
    const destination = join(out, appName);
    await rm(destination, { recursive: true, force: true });
    await rename(bundle, destination);
    console.log(destination);
    if (options.stageReleaseDir) {
      const staged = await stageReleaseQualification(options.stageReleaseDir, {
        bundleDir: destination, version, signIdentity, withRuntime: options.withRuntime, withHelpers: options.withHelpers, helpers,
      });
      console.log(`Release qualification manifest: ${staged.manifestPath}`);
    }
    if (!options.withRuntime) console.log("Shell-only bundle. Use --with-runtime to include the workbench and Local Host.");
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
