// The desktop app ships exclusively for Apple Silicon Macs (M1-M#).
const SUPPORTED_DESKTOP_PLATFORM_KEYS = ["darwin-arm64"];
// node-pty prebuilds per platform; everything except darwin-arm64 is pruned from app.asar.
const NODE_PTY_PREBUILD_PLATFORM_KEYS = [
  "darwin-arm64",
  "darwin-x64",
  "linux-x64",
  "linux-arm64",
  "win32-arm64",
  "win32-x64",
];

// @ast-grep/napi platform packages (specs/patch-and-structural-edit-tools.md); the Apple Silicon
// desktop package keeps only darwin-arm64 and prunes all Intel Mac and Linux native binaries.
const AST_GREP_NAPI_PLATFORM_PACKAGES = [
  "darwin-arm64",
  "darwin-x64",
  "linux-arm64-gnu",
  "linux-arm64-musl",
  "linux-x64-gnu",
  "linux-x64-musl",
];

/** The @ast-grep/napi platform package suffix for the Apple Silicon macOS desktop target. */
export function resolveAstGrepNapiPackageSuffix(targetPlatformKey) {
  assertSupportedTargetPlatformKey(targetPlatformKey);
  return targetPlatformKey;
}

function assertSupportedTargetPlatformKey(targetPlatformKey) {
  if (!SUPPORTED_DESKTOP_PLATFORM_KEYS.includes(targetPlatformKey)) {
    throw new Error(`Unsupported desktop target platform: ${targetPlatformKey}`);
  }
}

export function createDesktopNativePackagePrunePatterns(targetPlatformKey) {
  assertSupportedTargetPlatformKey(targetPlatformKey);

  return [
    // PDF Preview has been Vite to enter renderer, pdfjs-dist of Canvas optional dependency
    // Only service Node and rendering; pnpm Installed across the platform 8 The set Canvas native You should not bring the installation package to the table.
    "!node_modules/@napi-rs/canvas/**",
    "!node_modules/@napi-rs/canvas-*/**",
    // The @lydell/node-pty-* platform packages feed remote Linux assets, not the desktop app.
    "!node_modules/@lydell/node-pty-*/**",
    // Unified use of the target when running the desktop prebuild, Do not include artifacts compiled on the installation machine or ABI bin Cache is brought into the platform package.
    "!node_modules/node-pty/build/**",
    "!node_modules/node-pty/bin/**",
    ...NODE_PTY_PREBUILD_PLATFORM_KEYS.filter((key) => key !== targetPlatformKey).map(
      (key) => `!node_modules/node-pty/prebuilds/${key}/**`,
    ),
    ...AST_GREP_NAPI_PLATFORM_PACKAGES.filter(
      (key) => key !== resolveAstGrepNapiPackageSuffix(targetPlatformKey),
    ).map(
      (key) => `!node_modules/@ast-grep/napi-${key}/**`,
    ),
    // The file editor's Tree-sitter grammars (specs/file-editor.md) are bundled into the renderer as
    // WASM assets by Vite; their npm packages also carry native Node bindings for every platform,
    // which the app never loads.
    "!node_modules/tree-sitter-*/**",
  ];
}

function normalizeAsarPath(path) {
  const normalized = path.trim().replaceAll("\\", "/");
  return normalized.startsWith("/") ? normalized : `/${normalized}`;
}

export function parseAsarListWithPackState(output) {
  return output
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const match = /^(pack|unpack)\s*:\s*(.+)$/.exec(line);
      if (!match) {
        throw new Error(`Unable to analyze asar pack state: ${line}`);
      }
      return { packState: match[1], path: normalizeAsarPath(match[2]) };
    });
}

function isNativeRuntimeFile(path, targetPlatformKey) {
  if (/\.(?:node|dll|dylib|exe)$/i.test(path)) return true;
  return path === `/node_modules/node-pty/prebuilds/${targetPlatformKey}/spawn-helper`;
}

export function findDesktopNativePackageViolations(entries, targetPlatformKey) {
  assertSupportedTargetPlatformKey(targetPlatformKey);
  const violations = [];

  for (const entry of entries) {
    const { packState, path } = entry;

    if (
      path === "/node_modules/@napi-rs/canvas" ||
      path.startsWith("/node_modules/@napi-rs/canvas/") ||
      path.startsWith("/node_modules/@napi-rs/canvas-")
    ) {
      violations.push(`Not to pack renderer No need Canvas native: ${path}`);
      continue;
    }

    if (/^\/node_modules\/tree-sitter-[^/]+(?:\/|$)/.test(path)) {
      violations.push(`Tree-sitter grammar packages are renderer assets, not app.asar content: ${path}`);
      continue;
    }

    if (path.startsWith("/node_modules/@lydell/node-pty-")) {
      violations.push(`Not to be packed for preparation only prebuild The platform source package: ${path}`);
      continue;
    }

    if (
      path.startsWith("/node_modules/node-pty/build/") ||
      path.startsWith("/node_modules/node-pty/bin/")
    ) {
      violations.push(`Not to pack installers made node-pty Products: ${path}`);
      continue;
    }

    const astGrepMatch = /^\/node_modules\/@ast-grep\/napi-([^/]+)/.exec(path);
    if (astGrepMatch && astGrepMatch[1] !== resolveAstGrepNapiPackageSuffix(targetPlatformKey)) {
      violations.push(`@ast-grep/napi includes a non-target platform package: ${path}`);
      continue;
    }

    const nodePtyPrebuildMatch = /^\/node_modules\/node-pty\/prebuilds\/([^/]+)/.exec(path);
    if (nodePtyPrebuildMatch && nodePtyPrebuildMatch[1] !== targetPlatformKey) {
      violations.push(`node-pty Includes non-targeted platforms prebuild: ${path}`);
      continue;
    }

    if (isNativeRuntimeFile(path, targetPlatformKey) && packState !== "unpack") {
      violations.push(`native The documents remain packed payload stayed app.asar: ${path}`);
    }
  }

  return violations;
}
