import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { defineConfig, type Options } from "tsup";
import { documentWorkerBuild } from "./scripts/document-worker-build.js";
import { getBuildMetadata } from "./scripts/build-metadata.mjs";
import { resolveDesktopProductFlavor } from "./scripts/desktop-product-identity.mjs";
// tsup will bundle profiles first; dynamically load build tools to avoid their import.meta.dirname being replaced with the desktop location.
const { loadBuiltinProviderConfig } = await import(
  pathToFileURL(resolve(import.meta.dirname, "../../scripts/builtin-provider-config.mjs")).href
);

const buildMetadata = getBuildMetadata();

// Manually load .env files; unlike Vite, tsup does not automatically read .env.*; these files only provide link-time constants.
function loadEnvFiles(): Record<string, string> {
  const vars: Record<string, string> = {};
  const files = ["../../.env", "../../.env.local"];
  if (process.env.NODE_ENV === "production") {
    files.push("../../.env.production");
  } else {
    files.push("../../.env.development", "../../.env.development.local");
  }
  for (const file of files) {
    if (existsSync(file)) {
      for (const line of readFileSync(file, "utf-8").split("\n")) {
        const match = line.match(/^(\w+)=(.*)$/);
        if (match) vars[match[1]] = match[2];
      }
    }
  }
  // Real environment variables have the highest priority.
  if (process.env.ORVLET_ENV) vars.ORVLET_ENV = process.env.ORVLET_ENV;
  return {
    ...vars,
    ...Object.fromEntries(
      Object.entries(process.env).filter(
        (entry): entry is [string, string] => entry[1] !== undefined,
      ),
    ),
  };
}

loadEnvFiles();
const { environment: orvletEnv } = await loadBuiltinProviderConfig();
// Install package identity and background environment separation: when ORVLET_PREVIEW_IDENTITY=1, the production build still runs packaged as Orvlet Preview Identity.
const orvletProductFlavor = resolveDesktopProductFlavor({ ...process.env, ORVLET_ENV: orvletEnv });
console.log(`[tsup] ORVLET_ENV=${orvletEnv} ORVLET_PRODUCT_FLAVOR=${orvletProductFlavor}`);

export function resolveDesktopTsupBundleSecurityOptions(
  runtimeEnv: Record<string, string | undefined> = process.env,
) {
  const isProduction = runtimeEnv.NODE_ENV === "production";
  const isE2ECoverageBuild = runtimeEnv.ORVLET_E2E_COVERAGE === "1";
  return {
    // Released package main/host/preload Not previously NODE_ENV=production the compression,
    // The product retains a large number of source code notes and formatting shifts, increasing the reverse and internal exposure risk.
    keepNames: isProduction && !isE2ECoverageBuild,
    minify: isProduction && !isE2ECoverageBuild,
    // Production package is not published sourcemap, continue to produce sourceMappingURL It will reveal ineffective transmission routes.
    // E2E coverage build Only to isolate app cache, Need to retain map can be given V8 bundle range
    // Returned to TypeScript Source code; normal publication construction remains no sourcemap.
    sourcemap: isE2ECoverageBuild || !isProduction,
  };
}

type DesktopTsupEsbuildOptions = {
  chunkNames?: string;
  legalComments?: "none" | "inline" | "eof" | "linked" | "external";
};

export function applyDesktopTsupEsbuildSecurityOptions(options: DesktopTsupEsbuildOptions) {
  // Preserve third-party license notices in distributed bundles.
  options.legalComments = "eof";
}

const desktopTsupBundleSecurityOptions = resolveDesktopTsupBundleSecurityOptions();

function createSharedDefines() {
  return {
    __ORVLET_VERSION__: JSON.stringify(buildMetadata.appVersion),
    __ORVLET_COMMIT__: JSON.stringify(buildMetadata.buildCommitId),
    __ORVLET_BUILD_TIME__: JSON.stringify(buildMetadata.buildTime),
    __ORVLET_ENV__: JSON.stringify(orvletEnv),
    __ORVLET_PRODUCT_FLAVOR__: JSON.stringify(orvletProductFlavor),
    // Packaged-app update acceptance only (specs/manual-in-app-updates.md, "Which feed"): `null`
    // unless a test build sets both variables; Main accepts it only for plain http to this Mac.
    __ORVLET_TEST_RELEASE_FEED__: JSON.stringify(testBuildReleaseFeed()),
  };
}

function testBuildReleaseFeed(): { url: string; publicKey: string } | null {
  const url = process.env.ORVLET_TEST_BUILD_RELEASE_FEED_URL?.trim();
  const publicKey = process.env.ORVLET_TEST_BUILD_RELEASE_FEED_KEY?.trim();
  if (!url || !publicKey) return null;
  console.warn(`[tsup] TEST BUILD: embedding the loopback test release feed ${url}`);
  return { url, publicKey };
}

const desktopNodeRuntimeExternals = [
  "electron",
  "node-pty",
  "ssh2",
  "undici",
  "yaml",
  // node-forge Internal dynamics require("crypto"), The internal entrance ESM main/host bundle after Electron Reported
  // Dynamic require of "crypto" is not supported. and undici It is also retained for external dependence when operating.
  "node-forge",
];

function createDevReadyMarkerHook(...targets: Array<"main" | "host" | "scheduler" | "preload">) {
  return async () => {
    for (const target of targets) {
      execFileSync(process.execPath, ["scripts/write-dev-ready-marker.mjs", target], { stdio: "inherit" });
    }
  };
}

const nodeOutputDirectories = ["main", "host", "scheduler", "shared-node"];
const entryRelativeSources = new Map<string, string>([
  [resolve("src/main/storageScanWorkerClient.ts"), "main/storageScanWorker.js"],
  [resolve("src/main/providerHost/providerHostMain.ts"), "main/providerHostKeeper.js"],
  [resolve("src/host/storagePreparationProcesses.ts"), "host/index.js"],
  [resolve("src/host/terminalHostLauncher.ts"), "host/terminalHost.js"],
  [resolve("../services/src/extraction/extractionWorkerClient.ts"), "host/hostExtractionWorker.js"],
  [resolve("../services/src/document-extraction/extract.ts"), "documents/documentExtractionWorker.js"],
]);

const desktopNodeLayout: NonNullable<Options["esbuildPlugins"]>[number] = {
  name: "desktop-node-layout",
  setup(build) {
    // The other tsup builds and Vite also write to out. Clear only the Node build's directories.
    let initialCleanup: Promise<unknown> | undefined;
    build.onStart(() => {
      const outDir = build.initialOptions.outdir ?? "out";
      initialCleanup ??= Promise.all(nodeOutputDirectories.map((dir) =>
        rm(resolve(outDir, dir), { recursive: true, force: true }),
      ));
      return initialCleanup.then(() => undefined);
    });
    build.onLoad({
      filter: /(?:storageScanWorkerClient|providerHostMain|storagePreparationProcesses|terminalHostLauncher|extractionWorkerClient|extract)\.ts$/,
    }, async ({ path }) => {
      const entry = entryRelativeSources.get(path);
      if (!entry) return;
      // Both entries and shared chunks sit one directory below out. Anchor sibling paths to
      // the owning entry so esbuild can move the caller between those directories.
      const source = await readFile(path, "utf8");
      const url = `new URL("../${entry}", import.meta.url)`;
      const contents = source
        .replaceAll("import.meta.url", `${url}.href`)
        .replaceAll("import.meta.dirname", `__desktopFileURLToPath(new URL(".", ${url})).slice(0, -1)`);
      return {
        contents: source.includes("import.meta.dirname")
          ? `import { fileURLToPath as __desktopFileURLToPath } from "node:url";\n${contents}`
          : contents,
        loader: "ts",
        resolveDir: dirname(path),
      };
    });
  },
};

/**
 * The license texts of the packages bundled into the guest's co-editing script, as a leading comment
 * (specs/collab-coediting.md, "Guest page /coedit"); Main also serves it as /coedit-licenses.txt.
 */
function collabGuestLicenseBanner(): string {
  const packages = ["yjs", "lib0", "y-protocols", "isomorphic.js"];
  const sections = packages.map((name) => {
    const dir = resolve(import.meta.dirname, "../../node_modules", name);
    const manifest = JSON.parse(readFileSync(resolve(dir, "package.json"), "utf8")) as { version?: string; license?: string };
    const text = readFileSync(resolve(dir, "LICENSE"), "utf8").replaceAll("*/", "* /").trim();
    return `${name} ${manifest.version ?? ""} (${manifest.license ?? "see below"})\n\n${text}`;
  });
  return `/*!\nThird-party software in this file. Their license texts follow.\n\n${sections.join("\n\n----------------------------------------\n\n")}\n*/`;
}

export default defineConfig([
  {
    name: "desktop-node",
    entry: {
      "main/index": "src/main/index.ts",
      "main/browserWebmRecorder": "src/main/browserView/electronBrowserWebmRecorder.ts",
      // Resource Manager Storage tab scan worker: runs in separate Worker thread managed by StorageService.
      "main/storageScanWorker": "src/main/storageScanWorker.ts",
      // Provider host keeper, run by this executable as Node (specs/persistent-provider-hosts.md).
      "main/providerHostKeeper": "src/main/providerHost/providerHostKeeperEntry.ts",
      // Main forks out/host/index.js: a small bootstrap that enables the Host's V8 compile cache
      // and then imports the Host itself, out/host/hostMain.js (specs/standalone-desktop.md).
      "host/index": "src/host/bootstrap.ts",
      "host/hostMain": "src/host/index.ts",
      "host/tasksStorageWorker": "src/host/tasksStorageWorker.ts",
      "host/storagePreparationWorker": "src/host/storagePreparationWorker.ts",
      // Detached terminal host for Keep terminals running after quit.
      "host/terminalHost": "src/host/terminalHostEntry.ts",
      // Code map parsing and Office text extraction off the Host's event loop.
      "host/hostExtractionWorker": "../services/src/extraction/hostExtractionWorker.ts",
      "scheduler/index": "src/scheduler/index.ts",
    },
    outDir: "out",
    format: "esm",
    platform: "node",
    target: "node22",
    // undici If it is main ESM bundle Directly connected, when running will fall inside it CommonJS require("assert"),
    // Electron loaded main The product will be reported Dynamic require of "assert" is not supported.
    // desktop preserve undici to external dependence remote Single documents bundle Again in isolation.
    external: desktopNodeRuntimeExternals,
    noExternal: [
      "@orvlet/server",
      "@orvlet/shared",
      "@orvlet/rpc",
      "@orvlet/services",
      "@orvlet/client",
      // Provider Refactor of workspace Package to Export TypeScript the source code; Electron Production does not operate
      // TS loader, must follow Desktop bundle Unity cannot leave the direction src/index.ts The naked package.
      "@orvlet/provider",
      "@orvlet/provider-node",
    ],
    // Build-time defines only; no endpoint, credential or identifier from the build environment is embedded.
    define: createSharedDefines(),
    esbuildPlugins: [desktopNodeLayout],
    esbuildOptions(options) {
      applyDesktopTsupEsbuildSecurityOptions(options);
      options.chunkNames = "shared-node/chunk-[hash]";
    },
    onSuccess: createDevReadyMarkerHook("main", "host", "scheduler"),
    ...desktopTsupBundleSecurityOptions,
  },
  {
    ...documentWorkerBuild,
    ...desktopTsupBundleSecurityOptions,
    esbuildOptions(options) {
      applyDesktopTsupEsbuildSecurityOptions(options);
    },
  },
  {
    name: "preload",
    entry: {
      "preload/browserVideoRecorder": "src/preload/browserVideoRecorder.ts",
      "preload/index": "src/preload/index.ts",
      "preload/resourceManager": "src/preload/resourceManager.ts",
    },
    outDir: "out",
    format: "cjs",
    platform: "node",
    target: "node22",
    external: ["electron"],
    noExternal: ["@orvlet/shared"],
    outExtension: () => ({ js: ".cjs" }),
    define: createSharedDefines(),
    esbuildOptions(options) {
      applyDesktopTsupEsbuildSecurityOptions(options);
    },
    onSuccess: createDevReadyMarkerHook("preload"),
    ...desktopTsupBundleSecurityOptions,
  },
  {
    // The embedded browser dialog bridge passes a function to contextBridge.executeInMainWorld,
    // which serializes it with toString() and runs it in the guest page. keepNames would wrap the
    // function's inner bindings in the bundle-level `__name` helper, which does not exist in the
    // guest main world ("ReferenceError: l is not defined"), so this entry is built without it.
    name: "preload-guest",
    entry: {
      "preload/embeddedBrowserJavaScriptDialog": "src/preload/embeddedBrowserJavaScriptDialog.ts",
      // MCP App bridge for the artifact partition (specs/mcp-apps.md); exposes nothing to pages.
      "preload/artifactMcpAppBridge": "src/preload/artifactMcpAppBridge.ts",
      // Live artifact bridge (specs/live-artifacts.md); exposes nothing to pages.
      "preload/artifactLiveBridge": "src/preload/artifactLiveBridge.ts",
    },
    outDir: "out",
    format: "cjs",
    platform: "node",
    target: "node22",
    external: ["electron"],
    noExternal: ["@orvlet/shared"],
    outExtension: () => ({ js: ".cjs" }),
    define: createSharedDefines(),
    esbuildOptions(options) {
      applyDesktopTsupEsbuildSecurityOptions(options);
    },
    ...desktopTsupBundleSecurityOptions,
    keepNames: false,
  },
  {
    // The guest's co-editing page script (specs/collab-coediting.md), served by Main's sharing
    // listener as /coedit.js. A browser bundle with Yjs and y-protocols inside (license notices kept).
    name: "collab-guest",
    entry: { "collab-guest/coedit": "src/renderer/collab-guest/coeditGuest.ts" },
    banner: { js: collabGuestLicenseBanner() },
    outDir: "out",
    format: "iife",
    platform: "browser",
    target: "es2020",
    noExternal: [/.*/],
    esbuildOptions(options) {
      applyDesktopTsupEsbuildSecurityOptions(options);
    },
    ...desktopTsupBundleSecurityOptions,
    sourcemap: false,
  },
]);
