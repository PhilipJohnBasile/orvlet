// Single owner of per-binary macOS Hardened Runtime entitlement assignment during
// electron-builder signing (specs/macos-hardened-runtime-entitlements.md).
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, posix, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_DESKTOP_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_SIGN_ATTEMPTS = 3;
const DEFAULT_RETRY_DELAY_MS = 5_000;

/** All entitlement plists referenced by macOS signing, relative to packages/desktop. */
export const MAC_ENTITLEMENTS_FILES = Object.freeze({
  main: "build/entitlements.mac.plist",
  inherit: "build/entitlements.mac.inherit.plist",
  helper: "build/entitlements.helper.plist",
  voice: "build/entitlements.voice.plist",
  appleData: "build/entitlements.apple-data.plist",
  nativeHelper: "build/entitlements.native-helper.plist",
});

const MAIN_EXECUTABLE_PATTERN = /^Contents\/MacOS\/[^/]+$/u;
const ELECTRON_RENDERER_GPU_PLUGIN_HELPER_PATTERN =
  /^Contents\/Frameworks\/[^/]+ Helper \((?:Renderer|GPU|Plugin)\)\.app(?:$|\/)/u;
const ELECTRON_UTILITY_HELPER_PATTERN = /^Contents\/Frameworks\/[^/]+ Helper\.app(?:$|\/)/u;
const VOICE_HELPER_PATTERN = /^Contents\/Resources\/voice\/orvlet-voice$/u;
const APPLE_DATA_HELPER_PATTERN = /^Contents\/Resources\/apple-data\/orvlet-apple-data$/u;

function toPosixPath(filePath) {
  return filePath.replaceAll("\\", "/");
}

function relativeBundlePath(filePath, appPath) {
  const normalizedFile = toPosixPath(resolve(filePath));
  const normalizedApp = toPosixPath(resolve(appPath));
  if (normalizedFile === normalizedApp) return "";
  const rel = toPosixPath(relative(normalizedApp, normalizedFile));
  if (!rel || rel === ".." || rel.startsWith("../") || posix.isAbsolute(rel)) {
    return null;
  }
  return rel;
}

/**
 * Resolves the exact least-privilege entitlement plist path for one file inside `<App>.app`.
 * Always returns an explicit plist path (never undefined, which would fall back to
 * @electron/osx-sign's overly broad default.darwin.plist).
 */
export function resolveMacFileEntitlements(
  filePath,
  appPath,
  { desktopRoot = DEFAULT_DESKTOP_ROOT } = {},
) {
  const rel = relativeBundlePath(filePath, appPath);
  if (rel === "") {
    return resolve(desktopRoot, MAC_ENTITLEMENTS_FILES.main);
  }
  if (rel === null) {
    return resolve(desktopRoot, MAC_ENTITLEMENTS_FILES.nativeHelper);
  }
  if (MAIN_EXECUTABLE_PATTERN.test(rel)) {
    return resolve(desktopRoot, MAC_ENTITLEMENTS_FILES.main);
  }
  if (ELECTRON_RENDERER_GPU_PLUGIN_HELPER_PATTERN.test(rel)) {
    return resolve(desktopRoot, MAC_ENTITLEMENTS_FILES.helper);
  }
  if (ELECTRON_UTILITY_HELPER_PATTERN.test(rel)) {
    return resolve(desktopRoot, MAC_ENTITLEMENTS_FILES.inherit);
  }
  if (VOICE_HELPER_PATTERN.test(rel)) {
    return resolve(desktopRoot, MAC_ENTITLEMENTS_FILES.voice);
  }
  if (APPLE_DATA_HELPER_PATTERN.test(rel)) {
    return resolve(desktopRoot, MAC_ENTITLEMENTS_FILES.appleData);
  }
  return resolve(desktopRoot, MAC_ENTITLEMENTS_FILES.nativeHelper);
}

/** Ensures every declared entitlement plist exists before codesigning starts. */
export function assertMacEntitlementsFilesExist(desktopRoot = DEFAULT_DESKTOP_ROOT) {
  for (const [role, relPath] of Object.entries(MAC_ENTITLEMENTS_FILES)) {
    const absPath = resolve(desktopRoot, relPath);
    if (!existsSync(absPath)) {
      throw new Error(`Missing macOS entitlements plist for ${role}: ${absPath}`);
    }
  }
}

/**
 * Wraps electron-builder's base optionsForFile so every signed Mach-O binary and nested bundle
 * receives its scoped entitlement plist while preserving hardenedRuntime, timestamp, requirements,
 * and additionalArguments.
 */
export function createMacOptionsForFile({
  appPath,
  baseOptionsForFile,
  desktopRoot = DEFAULT_DESKTOP_ROOT,
}) {
  if (!appPath) {
    throw new Error("macOS signing options must specify opts.app");
  }
  assertMacEntitlementsFilesExist(desktopRoot);
  return (filePath) => {
    const base = typeof baseOptionsForFile === "function" ? baseOptionsForFile(filePath) : {};
    return {
      ...base,
      entitlements: resolveMacFileEntitlements(filePath, appPath, { desktopRoot }),
    };
  };
}

function loadOsxSignAsync(desktopRoot = DEFAULT_DESKTOP_ROOT) {
  const reqDesktop = createRequire(resolve(desktopRoot, "package.json"));
  const reqBuilder = createRequire(reqDesktop.resolve("electron-builder/package.json"));
  const reqAppBuilderLib = createRequire(reqBuilder.resolve("app-builder-lib/package.json"));
  const osxSign = reqAppBuilderLib("@electron/osx-sign");
  if (typeof osxSign?.signAsync !== "function") {
    throw new Error("@electron/osx-sign does not export signAsync");
  }
  return osxSign.signAsync;
}

function delay(ms) {
  return new Promise((resolvePromise) => {
    setTimeout(resolvePromise, ms);
  });
}

/**
 * electron-builder `mac.sign` hook: signs the bundle with per-binary least-privilege entitlements
 * via @electron/osx-sign. Fails closed when no signing identity was resolved (matching
 * electron-builder's forceCodeSigning contract for production builds).
 */
export async function signMacAppWithScopedEntitlements(opts, packager, deps = {}) {
  const desktopRoot = deps.desktopRoot ?? DEFAULT_DESKTOP_ROOT;
  if (!opts?.app) {
    throw new Error("macOS signing requires opts.app");
  }
  if (!opts.identity) {
    const force = packager?.forceCodeSigning === true;
    throw new Error(
      force
        ? "Cannot sign macOS app: forceCodeSigning is enabled but no valid signing identity was found."
        : "Cannot sign macOS app: no signing identity was provided.",
    );
  }

  const optionsForFile = createMacOptionsForFile({
    appPath: opts.app,
    baseOptionsForFile: opts.optionsForFile,
    desktopRoot,
  });
  const signAsync = deps.signAsync ?? loadOsxSignAsync(desktopRoot);
  const attempts = deps.attempts ?? DEFAULT_SIGN_ATTEMPTS;
  const retryDelayMs = deps.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
  const signOpts = { ...opts, optionsForFile };

  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await signAsync(signOpts);
    } catch (error) {
      lastError = error;
      if (attempt < attempts && retryDelayMs > 0) {
        await delay(retryDelayMs * attempt);
      }
    }
  }
  throw lastError;
}
