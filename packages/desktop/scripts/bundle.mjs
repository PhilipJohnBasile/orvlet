#!/usr/bin/env node

/* eslint-disable max-lines */
// The script combines the packaging entry point, retry strategy, timing, and product trial logic; refactoring it in the short term would affect CI and stability.
// First keep the goal focused, then split the module according to "parameter parsing / implementation construction / product testing".

import { spawn } from "node:child_process";
import { readdirSync, statSync } from "node:fs";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import process from "node:process";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { collectRuntimeModuleClosureEntries } from "./runtime-dependency-closure.mjs";
import { resolveDesktopProductIdentity } from "./desktop-product-identity.mjs";
import {
  findDesktopNativePackageViolations,
  parseAsarListWithPackState,
} from "./desktop-native-package-policy.mjs";
import {
  resolveSpawnRuntimeOptions,
  runCommand,
  runCommandAndReadStdout,
} from "../../../scripts/spawn-command.mjs";

const desktopRoot = resolve(import.meta.dirname, "..");
const workspaceRoot = resolve(desktopRoot, "../..");
const requireFromBundle = createRequire(import.meta.url);
const asarCliPath = resolve(
  dirname(requireFromBundle.resolve("@electron/asar/package.json")),
  "bin",
  "asar.js",
);
const runtimeModuleLookupRoots = [
  desktopRoot,
  workspaceRoot,
  resolve(desktopRoot, "node_modules", ".pnpm", "node_modules"),
  resolve(workspaceRoot, "node_modules", ".pnpm", "node_modules"),
];
const pnpmCommand = "pnpm";
// Apple Silicon macOS (M1-M#) only.
const DEFAULT_TARGET_OS = "mac";
const DEFAULT_TARGET_ARCH = "arm64";
const desktopDistDir = process.env.ORVLET_DESKTOP_DIST_DIR || "dist";
const desktopDistRoot = resolve(desktopRoot, desktopDistDir);
const desktopProductIdentity = resolveDesktopProductIdentity(process.env);

const osAliasMap = new Map([
  ["mac", "mac"],
  ["macos", "mac"],
  ["darwin", "mac"],
  ["osx", "mac"],
]);

// Apple Silicon (arm64) only. Intel (x64) Macs and non-macOS desktop targets are not supported.
const archAliasMap = new Map([
  ["arm64", "arm64"],
  ["aarch64", "arm64"],
]);

const osBuilderFlagMap = {
  mac: "--mac",
};

const archBuilderFlagMap = {
  arm64: "--arm64",
};

const artifactExtensionsByOs = {
  mac: [".dmg", ".zip"],
};
const artifactArchHintsByArch = {
  arm64: ["arm64", "aarch64"],
};

/** Node's platform name for a bundle target OS. */
function platformForOs(os) {
  return os === "mac" ? "darwin" : os;
}
const commandStdoutMaxBuffer = 64 * 1024 * 1024;
const requiredRuntimeModules = [
  "pngjs",
  // The services' agent detection will require("undici") at runtime.
  // If the pngjs/ssh2 test dependencies end up in the packaging chain, they leave a bad bundle where "the product can be built but the main process fails to start: undici missing".
  // Include undici here; the mechanical test can stop the problem at the bundle phase.
  "undici",
  // The app signing CA itself is produced by node-forge; its internal dynamic require("crypto") entry point will collapse the ESM main bundle,
  // Therefore, it is retained as an external dependency; the production package must explicitly test that the package is present in app.asar, avoiding failures that cause startup issues or crashes.
  "node-forge",
  // ssh2 The key dependence chain ( asn1/bcrypt-pbkdf/tweetnacl)If there is a lack,
  // Connecting Distance workspace The time will keyParser Stage to go straight MODULE_NOT_FOUND.
  // here to take ssh2 The key dependence chain is included in mechanical test, avoiding the outflow of bad packages.
  "asn1",
  "bcrypt-pbkdf",
  "tweetnacl",
];
const electronBuilderRetryCount = 3;
const electronBuilderRetryDelayMs = 5_000;
const electronBuilderHeartbeatIntervalMs = 30_000;
export const OFFICIAL_ELECTRON_BUILDER_BINARIES_MIRROR =
  "https://github.com/electron-userland/electron-builder-binaries/releases/download/";

// Electron runtime archives use Electron's own default source (GitHub releases) unless the builder
// names a mirror explicitly. Returns undefined when no mirror is configured.
export function resolveElectronMirror(env = process.env) {
  const existingMirror =
    env.NPM_CONFIG_ELECTRON_MIRROR ||
    env.npm_config_electron_mirror ||
    env.npm_package_config_electron_mirror ||
    env.ELECTRON_MIRROR;
  return existingMirror?.trim() || undefined;
}

export function createElectronRuntimeMirrorEnv(mirror) {
  return {
    // electron-builder.config.js reads the runtime mirror from ORVLET_ELECTRON_RUNTIME_MIRROR.
    // The generic ELECTRON_MIRROR variables are cleared for the child process: @electron/get reads them
    // for every artifact, so they would also redirect electron-builder's helper binaries (dmg-builder, NSIS).
    ORVLET_ELECTRON_RUNTIME_MIRROR: mirror ?? "",
    ELECTRON_MIRROR: "",
    NPM_CONFIG_ELECTRON_MIRROR: "",
    npm_config_electron_mirror: "",
    npm_package_config_electron_mirror: "",
  };
}

export function resolveElectronBuilderBinariesMirror(env = process.env) {
  const existingMirror =
    env.NPM_CONFIG_ELECTRON_BUILDER_BINARIES_MIRROR ||
    env.npm_config_electron_builder_binaries_mirror ||
    env.npm_package_config_electron_builder_binaries_mirror ||
    env.ELECTRON_BUILDER_BINARIES_MIRROR;
  return existingMirror?.trim() || OFFICIAL_ELECTRON_BUILDER_BINARIES_MIRROR;
}

export function createElectronBuilderBinariesMirrorEnv(mirror) {
  return {
    // electron-builder's DOWNLOAD_OVERRIDE_URL takes priority over the mirror; clear it so the
    // resolved mirror is the only source.
    ELECTRON_BUILDER_BINARIES_DOWNLOAD_OVERRIDE_URL: "",
    ELECTRON_BUILDER_BINARIES_MIRROR: mirror,
    NPM_CONFIG_ELECTRON_BUILDER_BINARIES_DOWNLOAD_OVERRIDE_URL: "",
    NPM_CONFIG_ELECTRON_BUILDER_BINARIES_MIRROR: mirror,
    npm_config_electron_builder_binaries_download_override_url: "",
    npm_config_electron_builder_binaries_mirror: mirror,
    npm_package_config_electron_builder_binaries_download_override_url: "",
    npm_package_config_electron_builder_binaries_mirror: mirror,
  };
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function artifactNameMatchesArch(fileName, archHint) {
  // The installation package in some environments will be added after the architecture (such as mac-arm64_TEST.dmg).
  // Audit must be accepted "_" As a post-architecture separator, otherwise the package has been generated but the audit phase will be misreported and the product will not be found.
  return new RegExp(`-${escapeRegExp(archHint.toLowerCase())}(?:[._-])`, "i").test(fileName);
}

function printHelp() {
  console.log(`Desktop packaging (Apple Silicon macOS only)

Usage:
  pnpm bundle:desktop
  pnpm bundle:desktop -- --os mac --arch arm64

Options:
  --os, -o <mac>                Target operating system (Apple Silicon macOS only)
  --arch, -a <arm64>            Target architecture (Apple Silicon arm64 only)
  --skip-prepare               Skip prepare:runtime-assets
  --skip-build                 Skip pnpm build
  --dry-run                    Print the packaging command without executing it
  -h, --help                   Show this help

Environment variables:
  ORVLET_TARGET_OS              Equivalent to --os
  ORVLET_TARGET_ARCH            Equivalent to --arch
  ORVLET_MAC_ADHOC_PREVIEW=1     Ad-hoc local macOS signing; requires Preview identity
  ORVLET_MAC_ADHOC_INSTALL=1     Ad-hoc local replacement; requires production identity
  ORVLET_PREVIEW_IDENTITY=1     Use the separate Orvlet Preview application identity

Local ad-hoc signing is separate from release signing and notarization.
See specs/local-macos-preview.md for build and verification commands.
`);
}

function normalizeOs(rawOs) {
  const normalizedOs = osAliasMap.get(rawOs.toLowerCase());
  if (!normalizedOs) {
    throw new Error(`Target operating system not supported: ${rawOs}`);
  }
  return normalizedOs;
}

function normalizeArch(rawArch) {
  const normalizedArch = archAliasMap.get(rawArch.toLowerCase());
  if (!normalizedArch) {
    throw new Error(`Unsupported target architecture: ${rawArch}`);
  }
  return normalizedArch;
}

function parseArgs(argv) {
  const options = {
    os: process.env.ORVLET_TARGET_OS ?? null,
    arch: process.env.ORVLET_TARGET_ARCH ?? null,
    skipPrepare: process.env.ORVLET_SKIP_PREPARE === "1",
    skipBuild: process.env.ORVLET_SKIP_BUILD === "1",
    dryRun: false,
    positionals: [],
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];

    if (arg === "--") {
      continue;
    }

    if (arg === "-h" || arg === "--help") {
      printHelp();
      process.exit(0);
    }

    if (arg === "--dry-run") {
      options.dryRun = true;
      continue;
    }

    if (arg === "--skip-prepare") {
      options.skipPrepare = true;
      continue;
    }

    if (arg === "--skip-build") {
      options.skipBuild = true;
      continue;
    }

    if (arg === "-o" || arg === "--os") {
      options.os = argv[index + 1] ?? null;
      index += 1;
      continue;
    }

    if (arg.startsWith("--os=")) {
      options.os = arg.slice("--os=".length);
      continue;
    }

    if (arg === "-a" || arg === "--arch") {
      options.arch = argv[index + 1] ?? null;
      index += 1;
      continue;
    }

    if (arg.startsWith("--arch=")) {
      options.arch = arg.slice("--arch=".length);
      continue;
    }

    if (arg.startsWith("-")) {
      throw new Error(`Unsupported parameters: ${arg}`);
    }

    options.positionals.push(arg);
  }

  const positionalOs = options.positionals[0];
  const positionalArch = options.positionals[1];

  if (options.positionals.length > 2) {
    throw new Error(`Parameters too much: ${options.positionals.join(" ")}`);
  }

  const resolvedOs = normalizeOs(options.os ?? positionalOs ?? DEFAULT_TARGET_OS);
  const resolvedArch = normalizeArch(options.arch ?? positionalArch ?? DEFAULT_TARGET_ARCH);
  if (resolvedOs === "mac" && resolvedArch !== "arm64") {
    // There is no Intel (x64) macOS desktop package.
    throw new Error(`Unsupported target architecture: ${resolvedArch} (the macOS desktop app is Apple Silicon only)`);
  }

  return {
    os: resolvedOs,
    arch: resolvedArch,
    skipPrepare: options.skipPrepare,
    skipBuild: options.skipBuild,
    dryRun: options.dryRun,
  };
}

function run(command, args, envPatch = {}) {
  console.log(`[bundle] > ${command} ${args.join(" ")}`);

  runCommand(command, args, {
    cwd: desktopRoot,
    env: {
      ...process.env,
      ...envPatch,
    },
  });
}

function findBuiltArtifact(os, arch) {
  const distRoot = desktopDistRoot;
  const extensions = artifactExtensionsByOs[os] ?? [];
  const candidates = [];

  const archHints = artifactArchHintsByArch[arch] ?? [arch];

  for (const entry of readdirSync(distRoot, { withFileTypes: true })) {
    if (!entry.isFile()) {
      continue;
    }

    const fullPath = join(distRoot, entry.name);
    const lowerName = entry.name.toLowerCase();
    const matchesExtension = extensions.some((extension) =>
      lowerName.endsWith(extension.toLowerCase()),
    );
    const matchesArch = archHints.some((archHint) => artifactNameMatchesArch(lowerName, archHint));

    if (!matchesExtension || !matchesArch) {
      continue;
    }

    candidates.push({
      path: fullPath,
      mtimeMs: statSync(fullPath).mtimeMs,
    });
  }

  if (candidates.length === 0) {
    throw new Error(`not found ${os}/${arch} Packaging product documents, not able to perform volume audits`);
  }

  candidates.sort((left, right) => right.mtimeMs - left.mtimeMs);
  return candidates[0].path;
}
function runAndReadStdout(command, args) {
  return runCommandAndReadStdout(command, args, {
    cwd: desktopRoot,
    env: process.env,
    // `asar list app.asar` There will be a lot of file routes out in the current table bread,
    // Node.js spawnSync default 1MiB stdout Not enough, it will be directly ENOBUFS.
    // Explicitly flush output to prevent inspection errors from failing an otherwise valid packaging run.
    maxBuffer: commandStdoutMaxBuffer,
    stdio: ["ignore", "pipe", "inherit"],
  });
}

function sleep(ms) {
  return new Promise((resolvePromise) => {
    setTimeout(resolvePromise, ms);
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

function shouldRetryElectronBuilderFailure(output) {
  const normalizedOutput = output.toLowerCase();
  const transientSignals = [
    "github.com/electron-userland/electron-builder-binaries/releases/download",
    "electron-builder-binaries/",
    "nsis-resources-",
    'get "https://',
    " eof",
    "read: connection reset by peer",
    "connection reset by peer",
    "connectex",
    "timed out",
    "timeout",
    "socket hang up",
    "unexpected end of file",
    "err_electron_builder_cannot_execute",
  ];

  return transientSignals.some((signal) => normalizedOutput.includes(signal));
}

async function runElectronBuilderWithRetry(args, envPatch) {
  const retryEnvPatch = { ...envPatch };

  for (let attempt = 1; attempt <= electronBuilderRetryCount; attempt += 1) {
    console.log(
      `[bundle] > ${pnpmCommand} ${args.join(" ")} ${attempt > 1 ? `(retry ${attempt}/${electronBuilderRetryCount})` : ""}`.trim(),
    );

    const mergedEnv = {
      ...process.env,
      ...retryEnvPatch,
    };
    const result = await new Promise((resolvePromise) => {
      const child = spawn(pnpmCommand, args, {
        cwd: desktopRoot,
        env: mergedEnv,
        stdio: ["inherit", "pipe", "pipe"],
        ...resolveSpawnRuntimeOptions(pnpmCommand),
      });

      let outputBuffer = "";
      const startedAt = Date.now();
      let lastOutputAt = startedAt;
      const heartbeatTimer = setInterval(() => {
        const now = Date.now();
        // macOS codesign phase may not produce output for extended periods, risking CI timeout false positives.
        // Periodic heartbeat logs confirm the process is still running with elapsed and idle durations.
        console.log(
          `[bundle][heartbeat] electron-builder running elapsed_ms=${now - startedAt} idle_ms=${now - lastOutputAt}`,
        );
      }, electronBuilderHeartbeatIntervalMs);
      const appendOutput = (chunk, writeFn) => {
        const text = chunk.toString();
        outputBuffer += text;
        lastOutputAt = Date.now();
        writeFn(text);
      };

      child.stdout?.on("data", (chunk) =>
        appendOutput(chunk, (text) => process.stdout.write(text)),
      );
      child.stderr?.on("data", (chunk) =>
        appendOutput(chunk, (text) => process.stderr.write(text)),
      );

      child.on("error", (error) => {
        clearInterval(heartbeatTimer);
        resolvePromise({
          status: null,
          error,
          combinedOutput: `${outputBuffer}\n${error.message}`,
        });
      });

      child.on("close", (status) => {
        clearInterval(heartbeatTimer);
        resolvePromise({
          status,
          error: null,
          combinedOutput: outputBuffer,
        });
      });
    });

    if (!result.error && result.status === 0) {
      return;
    }

    const failureOutput = [
      result.combinedOutput,
      result.error?.message,
      typeof result.status === "number"
        ? `${pnpmCommand} ${args.join(" ")} failed with code ${result.status}`
        : null,
    ]
      .filter(Boolean)
      .join("\n");

    const shouldRetry =
      attempt < electronBuilderRetryCount && shouldRetryElectronBuilderFailure(failureOutput);
    if (!shouldRetry) {
      if (result.error) {
        throw result.error;
      }

      throw new Error(
        `${pnpmCommand} ${args.join(" ")} failed with code ${result.status ?? "unknown"}`,
      );
    }

    // electron-builder reports an interrupted download as ERR_ELECTRON_BUILDER_CANNOT_EXECUTE.
    // Retry only on download-class signals, a bounded number of times, so real build errors still fail.
    console.warn(
      `[bundle] electron-builder Downloads failure ${electronBuilderRetryDelayMs}ms Re-tests after (${attempt}/${electronBuilderRetryCount})`,
    );
    await sleep(electronBuilderRetryDelayMs);
  }
}

function resolveAppAsarPath(os, arch) {
  if (os === "mac" && arch === "arm64") {
    return resolve(
      desktopRoot,
      desktopDistDir,
      "mac-arm64",
      `${desktopProductIdentity.productName}.app`,
      "Contents",
      "Resources",
      "app.asar",
    );
  }

  throw new Error(`Unsupported target platform: ${os}/${arch} (the desktop app is Apple Silicon macOS only)`);
}

function verifyPackagedRuntimeDependencies(os, arch) {
  const appAsarPath = resolveAppAsarPath(os, arch);
  if (!existsSync(appAsarPath)) {
    throw new Error(`Lack of packaging products app.asar: ${appAsarPath}`);
  }

  // pnpm hoisted Depending on the arrangement, electron-builder It may be the time code to be installed app.asar,
  // But it is still rooted when it is really analyzed node_modules The child is dependent.
  // Lost here before module-details-from-path, This time it appeared again @fiahfy/icns Lack of pngjs,
  // The result is that the installation package can be generated, but the user starts the main process only because Cannot find module to collapse.
  // here is bundle Then make a mechanical test to avoid the bad package to continue to flow out.
  const asarEntriesWithPackState = parseAsarListWithPackState(
    // pnpm exec sets workspace engine warning Mixed in stdout, Strictly asar Analysis will fail.
    // Directly executing the locked version CLI, let stdout Only contained asar pack state, Not by relieving the detergent to absorb unknown output.
    runAndReadStdout(process.execPath, [asarCliPath, "list", "--is-pack", appAsarPath]),
  );
  const asarEntries = asarEntriesWithPackState.map((entry) => entry.path);

  const targetPlatformKey = `${platformForOs(os)}-${arch}`;
  const nativePackageViolations = findDesktopNativePackageViolations(
    asarEntriesWithPackState,
    targetPlatformKey,
  );
  if (nativePackageViolations.length > 0) {
    // afterPack Again to the end unpacked Make a mechanical test and avoid the following hook or builder
    // Return to other platforms native, or take unpack The document is written back app.asar payload.
    throw new Error(`Packaging products contain beyond the boundaries native Resources:\n- ${nativePackageViolations.join("\n- ")}`);
  }

  const runtimeModules = collectRuntimeModuleClosureEntries(
    requiredRuntimeModules,
    runtimeModuleLookupRoots,
  );
  const resolvableRuntimeModules = runtimeModules.filter((entry) => {
    if (!entry.sourceModulePath) {
      // afterPack It will actually be analyzed dependency injections according to the current platform; bundle The exam must also be kept in the same direction.
      // Otherwise, in certain CI environments, the injection step may pass while the subsequent test step fails.
      console.warn(
        `[bundle] runtime module not found in workspace, skip verify: ${entry.moduleName}; searched=${runtimeModuleLookupRoots
          .map((lookupRoot) => resolve(lookupRoot, "node_modules", entry.moduleName))
          .join(", ")}`,
      );
      return false;
    }
    return true;
  });

  for (const entry of resolvableRuntimeModules) {
    // Check the closure placement. A nested copy (for example @lmstudio/sdk/node_modules/zod)
    // is not the same package as a top-level module of the same name.
    const moduleRoot = `/${entry.targetRelativePath}`;
    const hasModule = asarEntries.some(
      (item) => item === moduleRoot || item.startsWith(`${moduleRoot}/`),
    );

    if (!hasModule) {
      // Examination is also undergoing according to the closing package, ensuring afterPack Injection of logic dependency can be bundle The stage fails directly.
      throw new Error(
        `Packaging products are dependent when they lack operation ${entry.moduleName} at ${entry.targetRelativePath}: ${appAsarPath}`,
      );
    }
  }
}

async function main() {
  const { os, arch, skipPrepare, skipBuild, dryRun } = parseArgs(process.argv.slice(2));
  const buildArgs = [
    "exec",
    "electron-builder",
    "--config",
    "electron-builder.config.js",
    osBuilderFlagMap[os],
    archBuilderFlagMap[arch],
  ];

  console.log(`[bundle] target=${os}/${arch}`);
  console.log(`[bundle] skipPrepare=${skipPrepare} skipBuild=${skipBuild}`);

  const buildEnv = {
    ORVLET_TARGET_OS: os,
    ORVLET_TARGET_ARCH: arch,
    ...(process.env.ORVLET_BUNDLE_REMOTE_ASSETS === "1" ? {} : { ORVLET_SKIP_REMOTE_ASSETS: "1" }),
    ...createElectronRuntimeMirrorEnv(resolveElectronMirror()),
    ...createElectronBuilderBinariesMirrorEnv(resolveElectronBuilderBinariesMirror()),
  };

  if (dryRun) {
    console.log(`[bundle] dry-run: ${pnpmCommand} ${buildArgs.join(" ")}`);
    process.exit(0);
  }

  if (!skipPrepare) {
    run(pnpmCommand, ["prepare:runtime-assets"], buildEnv);
  }

  if (!skipBuild) {
    run(pnpmCommand, ["build"], buildEnv);
  }

  await runTimedAsync("bundle:electron-builder", () =>
    runElectronBuilderWithRetry(buildArgs, buildEnv),
  );

  runTimedSync("bundle:verify-runtime-dependencies", () =>
    verifyPackagedRuntimeDependencies(os, arch),
  );

  const artifactPath = findBuiltArtifact(os, arch);
  runTimedSync("bundle:audit-bundle-size", () =>
    run(process.execPath, [
      resolve(desktopRoot, "scripts", "audit-bundle-size.mjs"),
      "--artifact-path",
      artifactPath,
    ]),
  );
}

const entryHref = process.argv[1] ? pathToFileURL(process.argv[1]).href : null;
if (entryHref === import.meta.url) {
  try {
    await main();
  } catch (error) {
    console.error(`[bundle] ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
