/* eslint-disable max-lines -- Electron Builder config keeps related packaging hooks together so build order stays explicit. */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { readFile, rm, stat, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { createRequire } from "node:module";
import { runCommand, runCommandAndReadStdout } from "../../scripts/spawn-command.mjs";
import { loadBuiltinProviderConfig } from "../../scripts/builtin-provider-config.mjs";
import { noticesFileName, stageElectronNotices } from "../../scripts/third-party-notices.mjs";
import { getBuildMetadata } from "./scripts/build-metadata.mjs";
import { assertPackagedSearchTools, assertSignedPackagedSearchTools, desktopSearchResources } from "./scripts/agent-ripgrep-package-assets.mjs";
import { collectRuntimeModuleClosureEntries } from "./scripts/runtime-dependency-closure.mjs";
import {
  assertContainedRuntimeLinks,
  materializeRuntimeModuleClosure,
} from "./scripts/runtime-module-materialization.mjs";
import { checkPackagedNodePty } from "./scripts/node-pty-package-assets.mjs";
import { cleanupPackagedSourcemaps } from "./scripts/packaged-sourcemap-cleanup.mjs";
import { assertPackagedProcessAuditTokenHelper } from "./scripts/build-process-audit-token-helper.mjs";
import { getTargetPlatform } from "./scripts/target-platform.mjs";
import {
  resolveDesktopArtifactSuffix,
  resolveDesktopProductIdentity,
} from "./scripts/desktop-product-identity.mjs";
import { assertReleasePathPrivacy } from "./scripts/mac-release-paths.mjs";
import { resolveMacSigningPolicy } from "./scripts/mac-signing-policy.mjs";
import {
  MAC_ENTITLEMENTS_FILES,
  signMacAppWithScopedEntitlements,
} from "./scripts/mac-entitlements-policy.mjs";
import {
  findDesktopNativePackageViolations,
  createDesktopNativePackagePrunePatterns,
  parseAsarListWithPackState,
  resolveAstGrepNapiPackageSuffix,
} from "./scripts/desktop-native-package-policy.mjs";
import { refreshMacAsarIntegrity, verifyMacAsarIntegrity } from "./scripts/mac-asar-integrity.mjs";
import { replaceAppAsarFromStaging } from "./scripts/app-asar-repack.mjs";
import {
  desktopDirectRuntimeDependencies,
  pruneRuntimePackageFiles,
  pruneUnreferencedRuntimePackages,
} from "./scripts/asar-runtime-package-prune.mjs";
import { addOpenAnyFileDocumentType } from "./scripts/document-types.mjs";
import { electronBuilderArchName, embedAndSignShortcutsExtension } from "./scripts/shortcuts-app-intents-packaging.mjs";
import { embedWidgetExtensionAfterSign } from "./scripts/widget-extension-packaging.mjs";

const buildMetadata = getBuildMetadata();
const targetPlatform = getTargetPlatform();
const builtinProviderConfig = await loadBuiltinProviderConfig();
const desktopProductIdentity = resolveDesktopProductIdentity({
  ...process.env,
  ORVLET_ENV: builtinProviderConfig.environment,
});
const { forceCodeSigning: macForceCodeSigning, ...macSigningPolicy } = resolveMacSigningPolicy({
  flavor: desktopProductIdentity.flavor,
  targetOs: targetPlatform.os,
});
const workspaceRoot = resolve(import.meta.dirname, "../..");
// Opt-in SSH/Docker releases use the output of `pnpm prepare:remote-assets`. Node.js itself
// downloads on demand (specs/ssh-remote-workspaces.md, "Node.js runtime on demand").
const remoteAssetReleaseDir = resolve(
  import.meta.dirname,
  "remote-assets/releases",
  buildMetadata.appVersion,
);
const bundleRemoteAssets = process.env.ORVLET_BUNDLE_REMOTE_ASSETS === "1";
const bundleOptionalPacks = process.env.ORVLET_BUNDLE_OPTIONAL_PACKS === "1";
const desktopPackageRoot = import.meta.dirname;
const runtimeModuleLookupRoots = [
  desktopPackageRoot,
  workspaceRoot,
  resolve(desktopPackageRoot, "node_modules", ".pnpm", "node_modules"),
  resolve(workspaceRoot, "node_modules", ".pnpm", "node_modules"),
];
const desktopDistDir = process.env.ORVLET_DESKTOP_DIST_DIR || "dist";
// `pnpm exec asar` relies on `.bin/asar`, but @electron/asar is only a transitive dependency of electron-builder.
// Resolve @electron/asar directly and run its CLI with Node so the hoisted layout cannot break `asar list`.
const requireFromConfig = createRequire(import.meta.url);
const asarCliPath = resolve(
  dirname(requireFromConfig.resolve("@electron/asar/package.json")),
  "bin",
  "asar.js",
);
const REQUIRED_ASAR_RUNTIME_MODULES = [
  // @fiahfy/icns requires pngjs at runtime; under pnpm hoisted layout electron-builder can omit it.
  "pngjs",
  // @orvlet/services dynamically calls require("undici") for ProxyAgent in connectivity checks.
  // Although tsup bundles services code into the main/host output, it does not inline dynamic require calls;
  // electron-builder may omit hoisted undici, causing macOS packages to crash on launch with:
  // Cannot find module "undici". Force-inject undici into app.asar so installed packages run stably.
  "undici",
  // node-forge is listed only in bundle.mjs validation allowlist, relying on electron-builder to pack it into app.asar.
  // Just like yauzl lacking pend, test-required modules must have their sub-dependencies accounted for;
  // afterPack skips it if already present without altering packaging output.
  "node-forge",
  // Export logs (main process) writes its ZIP with yazl; under pnpm hoisted layout yazl may end up in app.asar
  // without its sub-dependency buffer-crc32. Inject yazl as a closure root so the ZIP writer is complete.
  "yazl",
  // In production, ssh2 is packaged into app.asar, but its dependency chain is pruned by electron-builder,
  // throwing: Cannot find module 'asn1' (require stack: ssh2 keyParser).
  // Inject ssh2's key dependency chain together to avoid SSH connection failures in packaged builds.
  "asn1",
  "bcrypt-pbkdf",
  "tweetnacl",
];
// Electron runtime archives come from Electron's own default source (GitHub releases) unless the
// builder names a mirror explicitly.
function resolveElectronDownloadMirror(env = process.env) {
  const existingMirror =
    env.ORVLET_ELECTRON_RUNTIME_MIRROR ||
    env.NPM_CONFIG_ELECTRON_MIRROR ||
    env.npm_config_electron_mirror ||
    env.npm_package_config_electron_mirror ||
    env.ELECTRON_MIRROR;
  return existingMirror?.trim() || undefined;
}

const electronDownloadMirror = resolveElectronDownloadMirror();

const commandStdoutMaxBuffer = 64 * 1024 * 1024;
// Artifact environment suffix (e.g. _TEST); release flavor is distinguished by productName, while preview builds omit the suffix.
const desktopArtifactEnvSuffix = resolveDesktopArtifactSuffix(process.env);

const PACKAGING_PRUNE_PATTERNS = [
  "!**/*.map",
  "!**/*.pdb",
  "!**/__tests__/**",
  "!**/test/**",
  "!**/tests/**",
  "!**/example/**",
  "!**/examples/**",
  "!**/README*",
  "!**/CHANGELOG*",
  "!**/CONTRIBUTING*",
  "!**/CODE_OF_CONDUCT*",
  "!**/SECURITY*",
  // TypeScript declarations and bundled package documentation are never loaded at run time
  // (row 1618 release metrics: about 10 MB of app.asar, mostly es-toolkit, shiki and @shikijs
  // .d.mts/.d.cts files and the ai/docs MDX pages). Explicitly force-included packages such as
  // undici keep their files.
  "!**/*.d.ts",
  "!**/*.d.mts",
  "!**/*.d.cts",
  "!**/node_modules/*/docs/**",
  "!**/node_modules/@*/*/docs/**",
];

function buildDesktopArtifactName(platformName, extension = "${ext}") {
  // Test-environment artifacts must be distinguished from the official installer file names to avoid confusion during upload, download, or manual acceptance.
  return `\${productName}-${buildMetadata.appVersion}-${platformName}-\${arch}${desktopArtifactEnvSuffix}.${extension}`;
}

function runAsarCommand(args) {
  runCommand(process.execPath, [asarCliPath, ...args], {
    cwd: import.meta.dirname,
    env: process.env,
  });
}

function runAsarCommandAndReadStdout(args) {
  return runCommandAndReadStdout(process.execPath, [asarCliPath, ...args], {
    cwd: import.meta.dirname,
    env: process.env,
    // As app.asar grows, asar list output can exceed the default buffer and trigger ENOBUFS.
    // Use an expanded buffer so dependency inspection runs reliably during packaging.
    maxBuffer: commandStdoutMaxBuffer,
    stdio: ["ignore", "pipe", "inherit"],
  });
}

function runTimedSync(label, fn) {
  const startMs = Date.now();
  console.log(`[ci][timer] ${label} start`);
  try {
    return fn();
  } finally {
    console.log(`[ci][timer] ${label} end duration_ms=${Date.now() - startMs}`);
  }
}

async function runTimedAsync(label, fn) {
  const startMs = Date.now();
  console.log(`[ci][timer] ${label} start`);
  try {
    return await fn();
  } finally {
    console.log(`[ci][timer] ${label} end duration_ms=${Date.now() - startMs}`);
  }
}

function resolvePackagedResourcesDir(context) {
  const appName = `${context.packager?.appInfo?.productFilename ?? "Orvlet"}.app`;
  return resolve(context.appOutDir, appName, "Contents", "Resources");
}

function resolveAppAsarPath(context) {
  return resolve(resolvePackagedResourcesDir(context), "app.asar");
}

function resolveDeclaredRuntimeModules() {
  // Materialize the whole declared graph: archive directory/link presence is not closure proof.
  return collectRuntimeModuleClosureEntries(REQUIRED_ASAR_RUNTIME_MODULES, runtimeModuleLookupRoots);
}

async function injectHoistedRuntimeModulesIntoAsar(context) {
  const appAsarPath = resolveAppAsarPath(context);
  if (!existsSync(appAsarPath)) {
    throw new Error(`Missing packaged app.asar: ${appAsarPath}`);
  }

  const runtimeModules = runTimedSync("afterPack:resolve-runtime-module-closure", () =>
    resolveDeclaredRuntimeModules(appAsarPath),
  );
  console.log(`[afterPack] declared runtime module placements=${runtimeModules.length}`);

  // On CI, TMPDIR may point inside .tmp which runner cleanup jobs might remove.
  // Ensure the parent temporary directory exists before calling mkdtempSync.
  mkdirSync(tmpdir(), { recursive: true });
  const stagingDir = mkdtempSync(resolve(tmpdir(), "orvlet-app-asar-"));
  try {
    runTimedSync("afterPack:asar-extract", () =>
      runAsarCommand(["extract", appAsarPath, stagingDir]),
    );

    const stagingNodeModulesDir = resolve(stagingDir, "node_modules");
    mkdirSync(stagingNodeModulesDir, { recursive: true });

    runTimedSync("afterPack:copy-runtime-modules", () => {
      const receipt = materializeRuntimeModuleClosure(stagingDir, runtimeModules);
      console.log(`[afterPack] materialized runtime packages=${receipt.materialized}; absent optional=${receipt.optionalMissing.join(",") || "none"}`);
    });

    // Renderer-only libraries are already inside the Vite bundle; drop every top-level package no
    // runtime bundle can load (specs/first-release-cleanup-row1618.md, "Packaged node_modules").
    runTimedSync("afterPack:prune-unreferenced-runtime-packages", () =>
      pruneStagedRuntimePackages(stagingDir),
    );
    runTimedSync("afterPack:prune-runtime-package-files", () => {
      const { removedFiles, removedBytes } = pruneRuntimePackageFiles(stagingDir);
      assertContainedRuntimeLinks(stagingDir);
      console.log(`[afterPack] pruned runtime package files=${removedFiles} bytes=${removedBytes}`);
    });

    await runTimedAsync("afterPack:asar-pack", () =>
      replaceAppAsarFromStaging({
        sourceDir: stagingDir,
        appAsarPath,
        targetPlatformKey: targetPlatform.key,
        runAsarCommand,
      }),
    );
  } finally {
    rmSync(stagingDir, { force: true, recursive: true });
  }
}

const REMOTE_ASSET_RELEASE_FILTER = [
  "**/*",
  "!node/**",
  "!manifest-darwin-x64.json",
  "!orvlet/darwin-x64/**",
  "!node-pty/darwin-x64/**",
  "!tools/darwin-x64/**",
  "!tools/darwin-arm64/{bfs,ugrep}/**",
  `!server/${noticesFileName}`,
  `!node-pty/*/${noticesFileName}`,
  `!orvlet/${noticesFileName}`,
  `!orvlet/{darwin-arm64,darwin-x64,linux-arm64,linux-x64}/${noticesFileName}`,
];

export function resolveRemoteAssetExtraResources(releaseDir, env = process.env) {
  if (env.ORVLET_BUNDLE_REMOTE_ASSETS !== "1" || !existsSync(releaseDir)) return [];
  const filter = [...REMOTE_ASSET_RELEASE_FILTER];
  if (existsSync(resolve(releaseDir, "orvlet/orvlet.cjs"))) {
    filter.push("!orvlet/{darwin-arm64,linux-arm64,linux-x64}/**");
  }
  return [
    { from: releaseDir, to: "remote-assets", filter },
    ...(!existsSync(resolve(releaseDir, noticesFileName))
      ? [{ from: resolve(workspaceRoot, noticesFileName), to: `remote-assets/${noticesFileName}` }]
      : []),
  ];
}

export async function deduplicatePackagedRemoteAgent(resourcesDir) {
  const localAgent = resolve(resourcesDir, "orvlet/orvlet.cjs");
  const remoteAgent = resolve(resourcesDir, "remote-assets/orvlet/orvlet.cjs");
  if (!existsSync(localAgent) || !existsSync(remoteAgent)) return false;
  if ((await stat(localAgent)).size !== (await stat(remoteAgent)).size) return false;
  if (!(await readFile(localAgent)).equals(await readFile(remoteAgent))) return false;
  // Deploy reads the remote release's file, so keep that path pointing to the same bytes.
  await rm(remoteAgent);
  await symlink("../../orvlet/orvlet.cjs", remoteAgent);
  return true;
}

function pruneStagedRuntimePackages(stagingDir) {
  const desktopManifest = JSON.parse(readFileSync(resolve(desktopPackageRoot, "package.json"), "utf8"));
  const alwaysKeep = [
    ...new Set([...desktopDirectRuntimeDependencies(desktopManifest), ...REQUIRED_ASAR_RUNTIME_MODULES]),
  ];
  const stagedSeed = (name) => existsSync(resolve(stagingDir, "node_modules", name, "package.json"));
  const seedsBefore = alwaysKeep.filter(stagedSeed);
  const result = pruneUnreferencedRuntimePackages(stagingDir, { alwaysKeep });
  if (result.skipped) {
    console.log("[afterPack] asar prune skipped (ORVLET_KEEP_UNREFERENCED_ASAR_PACKAGES=1)");
    return;
  }
  console.log(
    `[afterPack] asar prune removed packages=${result.remove.length} bytes=${result.removedBytes} kept=${result.keep.length}`,
  );
  console.log(
    `[afterPack] asar prune largest removed: ${result.remove
      .slice(0, 15)
      .map((entry) => `${entry.name}(${entry.bytes})`)
      .join(", ")}`,
  );
  // The seeds must survive; a missing one means the closure walk is wrong, not that it is unused.
  const missingSeeds = seedsBefore.filter((name) => !stagedSeed(name));
  if (missingSeeds.length > 0) {
    throw new Error(`[afterPack] asar prune removed declared runtime packages: ${missingSeeds.join(", ")}`);
  }
}

function assertNoPackagedRemoteNodeRuntimes(context) {
  const packagedNodeDir = resolve(resolvePackagedResourcesDir(context), "remote-assets", "node");
  if (existsSync(packagedNodeDir)) {
    throw new Error(
      `Remote Node.js runtimes must not be packaged (they are downloaded on demand): ${packagedNodeDir}`,
    );
  }
}

async function stripPackagedSourcemapReferences(context) {
  // electron-builder files configuration excludes .map files, but sourceMappingURL comments in JS/CSS
  // files remain; runtime module injection during afterPack can also introduce third-party sourceMappingURL lines.
  // Clean source map references from app.asar and unpacked/extraResources before releasing.
  await cleanupPackagedSourcemaps({
    appAsarPath: resolveAppAsarPath(context),
    resourcesDir: resolvePackagedResourcesDir(context),
    runAsarCommand,
    runTimedSync,
    runTimedAsync,
    replaceAppAsarFromStaging: ({ sourceDir, appAsarPath }) =>
      replaceAppAsarFromStaging({
        sourceDir,
        appAsarPath,
        targetPlatformKey: targetPlatform.key,
        runAsarCommand,
      }),
  });
}

function assertPackagedNativeResourcePolicy(context) {
  const appAsarPath = resolveAppAsarPath(context);
  const entries = parseAsarListWithPackState(
    runAsarCommandAndReadStdout(["list", "--is-pack", appAsarPath]),
  );
  const violations = findDesktopNativePackageViolations(entries, targetPlatform.key);
  if (violations.length > 0) {
    // supportedArchitectures allows preparing multi-platform dependencies in the workspace,
    // but the final installer package must only contain native binaries for the target platform.
    // Prevent bundling native assets from other architectures to avoid bloating the installer by hundreds of MiBs.
    throw new Error(`Packaged native resource policy violation:\n- ${violations.join("\n- ")}`);
  }
}

function assertPackagedNodePtyPrebuild(context, prepare = false) {
  return checkPackagedNodePty({
    resourcesDir: resolvePackagedResourcesDir(context),
    platformKey: targetPlatform.key,
    prepare,
  });
}

/** @type {import("electron-builder").Configuration} */
export default {
  forceCodeSigning: macForceCodeSigning,
  appId: desktopProductIdentity.appId,
  buildVersion: buildMetadata.buildVersion,
  extraMetadata: {
    version: buildMetadata.packageVersion,
    orvletReleaseVersion: buildMetadata.appVersion,
    homepage: "https://github.com/PhilipJohnBasile/orvlet",
    author: {
      name: "Orvlet contributors",
      email: "PBasile@Basilecom.com",
    },
  },
  // macOS codesign signs each locale pack in Electron.framework individually.
  // Prune unused languages to en-US only to reduce signing invocations and speed up CI packaging.
  electronLanguages: ["en-US"],
  // Pin the Electron version explicitly to match what desktop currently uses,
  // preventing electron-builder from making incorrect version inferences from the workspace pnpm tree.
  electronVersion: "41.0.3",
  // Configure electronDownload directly so an explicit ELECTRON_MIRROR only affects Electron runtime zips
  // without overriding mirrorOptions for other downloaders.
  ...(electronDownloadMirror ? { electronDownload: { mirror: electronDownloadMirror } } : {}),
  productName: desktopProductIdentity.productName,
  directories: {
    // Support parallel arm64/x64 macOS builds in the same checkout by isolating output directories by architecture,
    // preventing one job from cleaning the output of another concurrently signed app.
    output: desktopDistDir,
    buildResources: "build",
  },
  files: [
    "out/**/*",
    "package.json",
    "!out/tsconfig*.tsbuildinfo",
    "!node_modules/node-addon-api/**",
    // Exclude non-runtime documentation and map files from dependencies copied into app.asar,
    // while preserving LICENSE files.
    ...PACKAGING_PRUNE_PATTERNS,
    ...createDesktopNativePackagePrunePatterns(targetPlatform.key),
    "!node_modules/@orvlet/**",
    "!node_modules/react/**",
    "!node_modules/react-dom/**",
  ],
  asarUnpack: [
    // node-pty prebuilds contain executables (spawn-helper) that must be unpacked
    // from asar to execute properly; native pruning rules strip other platforms.
    `node_modules/node-pty/prebuilds/${targetPlatform.key}/**`,
    // The structural search engine's native addon (specs/patch-and-structural-edit-tools.md).
    `node_modules/@ast-grep/napi-${resolveAstGrepNapiPackageSuffix(targetPlatform.key)}/**`,
  ],
  afterExtract: async (context) => {
    // macOS rename phase strips the top-level archive license; re-stage notices after extract.
    const framework = context.packager.info.framework;
    const resources = resolve(context.appOutDir, framework.distMacOsAppName, "Contents", "Resources");
    await stageElectronNotices(context.appOutDir, resources, framework.version);
  },
  afterPack: async (context) => {
    await runTimedAsync("afterPack:assertPackagedProcessAuditTokenHelper", () =>
      assertPackagedProcessAuditTokenHelper(resolvePackagedResourcesDir(context)),
    );
    if (bundleRemoteAssets) {
      await deduplicatePackagedRemoteAgent(resolvePackagedResourcesDir(context));
    }
    await runTimedAsync("afterPack:injectHoistedRuntimeModulesIntoAsar", () =>
      injectHoistedRuntimeModulesIntoAsar(context),
    );
    await runTimedAsync("afterPack:assertPackagedSearchTools", () =>
      assertPackagedSearchTools({
        repoRoot: workspaceRoot,
        platformKey: targetPlatform.key,
        resourcesDir: resolvePackagedResourcesDir(context),
      }),
    );
    await runTimedAsync("afterPack:stripPackagedSourcemapReferences", () =>
      stripPackagedSourcemapReferences(context),
    );
    runTimedSync("afterPack:assertPackagedNativeResourcePolicy", () =>
      assertPackagedNativeResourcePolicy(context),
    );
    await runTimedAsync("afterPack:assertPackagedNodePtyPrebuild", () =>
      assertPackagedNodePtyPrebuild(context, true),
    );
    runTimedSync("afterPack:assertNoPackagedRemoteNodeRuntimes", () =>
      assertNoPackagedRemoteNodeRuntimes(context),
    );
    // Open any file with Orvlet (specs/dock-file-drop.md): Open With and Dock drops, never default.
    runTimedSync("afterPack:addOpenAnyFileDocumentType", () =>
      addOpenAnyFileDocumentType(
        resolve(resolvePackagedResourcesDir(context), "..", "Info.plist"),
        runCommandAndReadStdout,
      ),
    );
    if (context.electronPlatformName === "darwin") {
      await runTimedAsync("afterPack:refreshMacAsarIntegrity", () =>
        refreshMacAsarIntegrity(resolvePackagedResourcesDir(context)),
      );
    }
  },
  // Shortcuts and Siri (specs/shortcuts-app-intents-extension.md): electron-builder calls this only
  // after it signed the app. The App Intents extension is built, embedded in Contents/Extensions and
  // signed with the identity the app was just signed with; the app is then re-sealed.
  afterSign: async (context) => {
    await runTimedAsync("afterSign:verifyTerminalHelper", () => assertPackagedNodePtyPrebuild(context));
    await runTimedAsync("afterSign:embedAndSignShortcutsExtension", () =>
      embedAndSignShortcutsExtension({
        appOutDir: context.appOutDir,
        productFilename: context.packager.appInfo.productFilename,
        arch: electronBuilderArchName(context.arch),
        electronPlatformName: context.electronPlatformName,
      }),
    );
    // macOS widgets (specs/macos-widgets.md, "Packaging"): embedded in Contents/PlugIns and signed
    // with the same identity when an app group is configured (production Orvlet ships
    // LK32373PQQ.dev.orvlet.widgets; Preview stays null unless ORVLET_WIDGET_APP_GROUP is set).
    await runTimedAsync("afterSign:embedWidgetExtension", () =>
      embedWidgetExtensionAfterSign({
        appOutDir: context.appOutDir,
        productFilename: context.packager.appInfo.productFilename,
        arch: electronBuilderArchName(context.arch),
        electronPlatformName: context.electronPlatformName,
        configuredAppGroup: desktopProductIdentity.widgetAppGroup,
      }),
    );
    if (context.electronPlatformName === "darwin" && macSigningPolicy.identity !== null) {
      if (macForceCodeSigning) {
        await runTimedAsync("afterSign:verifyReleasePaths", () =>
          assertReleasePathPrivacy({
            app: resolve(resolvePackagedResourcesDir(context), "../.."),
            workspace: workspaceRoot,
          }),
        );
      }
      await runTimedAsync("afterSign:verifyMacAsarIntegrity", () =>
        verifyMacAsarIntegrity(resolvePackagedResourcesDir(context)),
      );
      await runTimedAsync("afterSign:verifySearchTools", () =>
        assertSignedPackagedSearchTools({
          appPath: resolve(resolvePackagedResourcesDir(context), "../.."),
          adHoc: macSigningPolicy.identity === "-",
        }),
      );
    }
  },
  extraResources: [
    ...(bundleOptionalPacks ? [{
      // Explicitly installed local Office.js pane; no startup CDN request or certificate trust.
      from: "resources/office-addin-v153-row761",
      to: "office-addin-v153-row761",
      filter: ["manifest.xml", "taskpane.html", "taskpane.js", "taskpane.css", "icon.png"],
    }] : []),
    {
      // User-installed MV3 extension for opt-in access to tabs opened by Orvlet.
      from: "resources/orvlet-chrome-extension",
      to: "orvlet-chrome-extension",
      filter: ["**/*"],
    },
    {
      // Apple Foundation Models bridge: on-device model served over loopback for the
      // user-configured OpenAI-compatible provider path.
      from: "resources/foundation-models",
      to: "foundation-models",
      filter: ["**/*"],
    },
    {
      // Computer Use helper: Accessibility, window capture and input for the built-in
      // Computer Use tools (specs/computer-use.md). Absent when it could not be built.
      from: "resources/computer-use",
      to: "computer-use",
      filter: ["**/*"],
    },
    {
      // Apple data connectors helper: EventKit and Contacts MCP server for the Calendar,
      // Reminders and Contacts connectors (specs/apple-connectors.md). Absent when not built.
      from: "resources/apple-data",
      to: "apple-data",
      filter: ["**/*"],
    },
    ...(bundleOptionalPacks ? [{
      // Hardware buddy helper: CoreBluetooth central for Orvlet Buddy devices
      // (specs/ble-hardware-buddy.md). Absent when it could not be built.
      from: "resources/ble-buddy",
      to: "ble-buddy",
      filter: ["orvlet-ble-buddy"],
    },
    {
      // iOS Simulator live view helper: ScreenCaptureKit window stream and pointer input for the
      // device screen pane (specs/ios-simulator-stream.md). Absent when it could not be built; the
      // pane then shows view-only simctl screenshots.
      from: "resources/ios-simulator-viewer",
      to: "ios-simulator-viewer",
      filter: ["orvlet-ios-simulator-viewer"],
    },
    {
      // ffmpeg media-edit MCP server, one bundled script run with the app's Node runtime and offered as
      // a built-in Settings > MCP entry the user enables (specs/media-edit-mcp.md). ffmpeg is not shipped.
      from: "resources/media-mcp",
      to: "media-mcp",
      filter: ["server.mjs", "README.md"],
    },
    {
      // Game tools MCP server (emulator debugger and native engine tools), one bundled script run with the app's
      // Node runtime and offered as a built-in Settings > MCP entry (specs/game-engine-mode.md). Compilers,
      // assemblers and libmgba are the user's own and are not shipped.
      from: "resources/game-tools-mcp",
      to: "game-tools-mcp",
      filter: ["server.mjs", "README.md"],
    }] : []),
    {
      // Voice input helper: on-device dictation with Apple's Speech framework
      // (specs/voice-input.md). Absent when it could not be built.
      from: "resources/voice",
      to: "voice",
      filter: ["**/*"],
    },
    // Code map (specs/code-map.md): Tree-sitter runtime and grammar WebAssembly files for the Host,
    // with their licenses. The renderer bundles its own copies through Vite.
    ...["web-tree-sitter", "tree-sitter-typescript", "tree-sitter-javascript", "tree-sitter-python", "tree-sitter-rust", "tree-sitter-java"].map((name) => ({
      from: `../../node_modules/${name}`,
      to: `tree-sitter/${name}`,
      filter: ["*.wasm", "LICENSE"],
    })),
    {
      // PDF text helper: PDFKit text and Vision OCR for knowledge collections
      // (specs/knowledge-collections.md). Absent when it could not be built.
      from: "resources/pdf-text",
      to: "pdf-text",
      filter: ["**/*"],
    },
    {
      // Image helper: ImageIO and vImage resize/compress, Vision background removal
      // (specs/native-image-helper-row2835.md). Absent when it could not be built; jimp is the fallback.
      from: "resources/image",
      to: "image",
      filter: ["orvlet-image"],
    },
    {
      // Cosine top-k helper: Accelerate and Metal vector scoring (specs/native-cosine-topk-row2836.md).
      // Absent when it could not be built; callers then use the JavaScript loop.
      from: "resources/cosine-topk",
      to: "cosine-topk",
      filter: ["orvlet-cosine-topk"],
    },
    {
      // NaturalLanguage fallback helper: offline NLEmbedding & NLLanguageRecognizer (specs/natural-language-fallback.md).
      from: "resources/natural-language",
      to: "natural-language",
      filter: ["orvlet-natural-language"],
    },
    {
      // Spotlight helper: indexes recent task titles when the user turns it on
      // (specs/shortcuts-and-spotlight.md). Absent when it could not be built.
      from: "resources/spotlight",
      to: "spotlight",
      filter: ["orvlet-spotlight"],
    },
    {
      // Consolidated macOS utility helper: LocalAuthentication auth, Quick Look thumbnails, haptics,
      // and E-core utility-QoS telemetry (specs/macos-native-helper-consolidation.md). Absent when not built.
      from: "resources/mac-kit",
      to: "mac-kit",
      filter: ["orvlet-mac-kit"],
    },
    {
      // App lock helper: Touch ID or the Mac password through LocalAuthentication
      // (specs/desktop-app-lock-v153-row-1025.md). Absent when it could not be built.
      from: "resources/device-owner-auth",
      to: "device-owner-auth",
      filter: ["orvlet-device-owner-auth"],
    },
    {
      from: "resources/mac-desktop-integration",
      to: "mac-desktop-integration",
      filter: ["orvlet-haptics", "orvlet-mac-notifications.node"],
    },
    {
      // Saved-password source of the browser credential fill: login-keychain internet passwords
      // (specs/browser-credential-fill-v153-row1376.md). Absent when it could not be built.
      from: "resources/browser-passwords",
      to: "browser-passwords",
      filter: ["orvlet-browser-passwords"],
    },
    {
      // Encrypted model vault helper (specs/encrypted-model-vaults.md). Only the production
      // executable; the test kit never ships. Absent when it could not be built.
      from: "resources/model-vault",
      to: "model-vault",
      filter: ["orvlet-model-vault"],
    },
    {
      // Secure Enclave audit-log signer (specs/audit-log-secure-enclave-v153.md). Absent when it
      // could not be built; the Host then signs with its software key and says so.
      from: "resources/audit-signing",
      to: "audit-signing",
      filter: ["orvlet-audit-signing"],
    },
    {
      // Secure Enclave SSH key helper (specs/ssh-agent-secure-enclave-v153-row-1155.md). Only the
      // production executable; the test kit never ships. Absent when it could not be built; Settings
      // then says Secure Enclave keys are unavailable.
      from: "resources/ssh-secure-enclave",
      to: "ssh-secure-enclave",
      filter: ["orvlet-ssh-secure-enclave"],
    },
    {
      // App lock helper: Touch ID or the Mac password through LocalAuthentication
      // (specs/desktop-app-lock-v153-row-1025.md). Absent when it could not be built.
      from: "resources/app-lock",
      to: "app-lock",
      filter: ["orvlet-app-lock"],
    },
    {
      // Kernel audit-token process identity for orphan recovery (specs/process-lifecycle.md, row 3295).
      // Main uses this executable because the packaged runtime omits koffi.
      from: "resources/process-audit-token",
      to: "process-audit-token",
      filter: ["orvlet-process-audit-token"],
    },
    {
      // Bundled release notes shown in Settings → What's new (specs/whats-new.md). No network.
      from: "release-notes",
      to: "release-notes",
      filter: ["*.md"],
    },
    {
      // Orvlet Engine: local MLX and GGUF inference supervised by Main, with MLX's Metal
      // library bundle next to it (specs/orvlet-engine.md). Absent when not built.
      from: "resources/orvlet-engine",
      to: "orvlet-engine",
      filter: ["**/*", ...(process.env.ORVLET_BUNDLE_ENGINE_SDK === "1" ? [] : ["!sdk/**"])],
    },
    {
      // Train and export worker for the optional Python add-on (specs/train-and-export.md). Plain
      // Python source; it runs only in the interpreter the user chose or created.
      from: "native/train-worker",
      to: "train-worker",
      filter: ["orvlet_mlx_vision.py", "orvlet_mlx_audio.py", "orvlet_omni_speech.py", "orvlet_streaming_asr.py", "orvlet_lco_omni_embed.py", "orvlet_train.py", "orvlet_dpo.py", "orvlet_grpo.py", "orvlet_sequence_packing.py", "orvlet_gradient_training.py", "orvlet_training_state.py", "orvlet_training_evaluation_v153_row1423.py", "orvlet_coreml_palettize.py", "orvlet_training_modes.py", "orvlet_vlm_training.py", "orvlet_vlm_grpo.py", "orvlet_vlm_rewards.py", "orvlet_learned_facts.py", "orvlet_pruning_row1561.py", "orvlet_pretrain_row1564.py", "orvlet_abc_row1564.py", "orvlet_distributed_rank_row1563.py", "orvlet_distributed_sft_row1563.py", "orvlet_temporal_adapter.py", "orvlet_ltx_adapter.py", "orvlet_audio_train_v153_row1558.py", "orvlet_distillation_v153.py", "orvlet_teacher_endpoint.py", "orvlet_teacher_relay.py", "orvlet_runner_job.py", "orvlet_diffusion_lora_torch.py", "orvlet_decision.py", "orvlet_mtp_adapter.py", "orvlet_shortlist_drafter.py", "orvlet_set_evaluation_row1614.py", "orvlet_dt_lora.py", "orvlet_depth_compression_row2000.py", "orvlet_shared_basis_merge.py", "orvlet_qat.py", "orvlet_adapter_soup.py", "orvlet_benchmark.py", "orvlet_bundle_verify_row2639.py", "orvlet_chatml_input_audit.py", "orvlet_completion_gate.py", "orvlet_direction.py", "orvlet_distill_xtok.py", "orvlet_early_stop.py", "orvlet_fused_head.py", "orvlet_judge.py", "orvlet_merge.py", "orvlet_merge_methods.py", "orvlet_merge_parity_guards.py", "orvlet_moe_upcycle.py", "orvlet_multi_lora.py", "orvlet_optimize.py", "orvlet_preference_objectives.py", "orvlet_preflight.py", "orvlet_pretrain_mix.py", "orvlet_quant_export.py", "orvlet_quant_merge.py", "orvlet_quant_recovery_row2197.py", "orvlet_rl.py"],
    },
    { from: resolve(workspaceRoot, noticesFileName), to: noticesFileName },
    {
      // Orvlet's built-in Provider Registry config is the single source of truth for static Provider/Model definitions.
      // Official release: avoid the production host falling back to the old hardcoded Catalog/Preset.
      from: builtinProviderConfig.sourcePath,
      to: "config/provider/orvlet-builtin.json",
    },
    {
      // Application icon: placed in the resources directory after packaging; the main process loads it via process.resourcesPath.
      from: "build/icon.png",
      to: "icon.png",
    },
    {
      // Bundled agent runtime assets under resources/orvlet.
      // Built agent JS bundle (orvlet/orvlet.cjs) executed by Electron's Node runtime (ELECTRON_RUN_AS_NODE)
      // via `orvlet.cjs app-server --stdio`, eliminating the need for a separate Node runtime.
      from: `bundled-agents/${targetPlatform.key}/orvlet`,
      to: "orvlet",
      filter: ["**/*", "!**/*.map"],
    },
    // Keep both native executables in the signed tools tree. The agent directory holds JavaScript.
    ...desktopSearchResources({ repoRoot: workspaceRoot, platformKey: targetPlatform.key }),
    ...resolveRemoteAssetExtraResources(remoteAssetReleaseDir),
  ],
  // Reuse prebuilt binaries prepared during install rather than triggering local compilations via electron-rebuild.
  npmRebuild: false,
  // MCP Bundles (specs/mcp-bundles.md): opening a .mcpb/.dxt file shows the install dialog; nothing
  // is installed until the user confirms.
  fileAssociations: [
    { ext: "mcpb", name: "MCP Bundle", description: "MCP Bundle", role: "Viewer", rank: "Default" },
    {
      ext: "dxt",
      name: "MCP Bundle (DXT)",
      description: "MCP Bundle (DXT)",
      role: "Viewer",
      rank: "Alternate",
    },
  ],
  // orvlet:// links (macOS CFBundleURLTypes in Info.plist). Only the packaged app declares the
  // scheme; development copies never do (specs/orvlet-links.md, "Scheme registration").
  protocols: [
    {
      // Use the product name as the protocol display name.
      name: desktopProductIdentity.productName,
      schemes: ["orvlet"],
    },
    {
      // http and https make Orvlet a choice in System Settings → Desktop & Dock → Default web browser. The user picks it
      // there; Orvlet never registers itself as the default (specs/default-web-browser.md).
      name: `${desktopProductIdentity.productName} web page`,
      schemes: ["http", "https"],
    },
  ],
  mac: {
    target: ["dmg", "zip"],
    minimumSystemVersion: "27.0",
    bundleShortVersion: buildMetadata.bundleShortVersion,
    category: "public.app-category.developer-tools",
    artifactName: buildDesktopArtifactName("mac"),
    extendInfo: {
      OrvletReleaseVersion: buildMetadata.appVersion,
      CFBundleGetInfoString: `${desktopProductIdentity.productName} ${buildMetadata.appVersion}`,
      // Handoff of the open task (specs/desktop-windows.md): only the task id is in the activity.
      // Opening a Spotlight result for a task continues it in the app (specs/shortcuts-and-spotlight.md).
      NSUserActivityTypes: ["app.orvlet.task", "com.apple.corespotlight.searchableitem"],
      NSAppleEventsUsageDescription: `${desktopProductIdentity.productName} controls Notes, Mail, Music and Messages only when a task you started uses that connector in Settings → Connectors; changes follow your approval settings, and sending a message always asks.`,
      // Apple data connectors (specs/apple-connectors.md): macOS prompts only when the user turns a
      // connector on and chooses Request access in Settings → Connectors.
      NSCalendarsFullAccessUsageDescription: `${desktopProductIdentity.productName} reads your calendar events when a task you started uses the Calendar connector. Events stay on this Mac except inside requests to the model provider you chose.`,
      NSRemindersFullAccessUsageDescription: `${desktopProductIdentity.productName} reads your reminders, and creates one when a task you started uses the Reminders connector (following your approval settings).`,
      NSContactsUsageDescription: `${desktopProductIdentity.productName} searches your contacts when a task you started uses the Contacts connector. Results stay on this Mac except inside requests to the model provider you chose.`,
      // Voice input (specs/voice-input.md): macOS asks only when the user first presses the mic or
      // chooses Request access in Settings → Voice. Recognition runs on this Mac.
      NSMicrophoneUsageDescription: `${desktopProductIdentity.productName} listens to your microphone only while you dictate, use voice mode or record a meeting. Speech is recognized on this Mac and audio is never uploaded.`,
      // Hardware buddy (specs/ble-hardware-buddy.md): macOS asks when the user first scans for a device.
      NSBluetoothAlwaysUsageDescription: `${desktopProductIdentity.productName} connects to the Orvlet Buddy device you pick to show task status and receive its button presses.`,
      NSSpeechRecognitionUsageDescription: `${desktopProductIdentity.productName} uses on-device speech recognition to turn your dictation into text. Audio never leaves this Mac.`,
      // LAN sharing and remote control (specs/orvlet-engine-lan-sharing.md, specs/remote-control.md):
      // macOS asks for Local Network access when the user turns sharing on.
      NSLocalNetworkUsageDescription: `${desktopProductIdentity.productName} uses your local network only when you turn on engine sharing or remote control, to answer devices you pair or give the key to.`,
      NSBonjourServices: ["_orvlet._tcp", "_openai._tcp"],
    },
    // Ad-hoc local previews are explicit; certificate signing and external release
    // notarization keep their existing flags and pre-signed resource policy.
    ...macSigningPolicy,
    gatekeeperAssess: false,
    entitlements: MAC_ENTITLEMENTS_FILES.main,
    entitlementsInherit: MAC_ENTITLEMENTS_FILES.inherit,
    // Apply per-binary least-privilege entitlements (specs/macos-hardened-runtime-entitlements.md):
    // Renderer/GPU/Plugin/UtilityProcess helpers get no TCC entitlements, while orvlet-voice and
    // orvlet-apple-data get only the exact TCC entitlements their macOS APIs require.
    sign: signMacAppWithScopedEntitlements,
  },
  dmg: {
    // Packaged assets exceed the default DMG size estimate. Set explicit DMG capacity to 3200m
    // to prevent truncated copies or missing Electron Framework binaries.
    size: "3200m",
    // Use custom installer background maps.
    background: "build/dmg_background.png",
    // Dedicated installer disk image icon.
    icon: "build/icon_installer.icns",
    contents: [
      // Coordinates for volume contents layout
      { x: 640, y: 56, type: "file", path: ".background.tiff" },
      { x: 640, y: 56, type: "file", path: ".VolumeIcon.icns" },
      { x: 130, y: 220 },
      { x: 410, y: 220, type: "link", path: "/Applications" },
    ],
  },
  // Updates use Orvlet's own signed release feed (specs/release-distribution.md), so electron-builder publishes nothing.
  publish: null,
};
