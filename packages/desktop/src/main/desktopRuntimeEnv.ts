import {
  readDesktopIdentityOverride,
  resolveDesktopBackgroundAcceptance,
  resolveDesktopRuntimeIdentity,
} from "../../scripts/desktop-runtime-identity.mjs";
import type { ConnectOptions } from "@orvlet/server/remote";
import {
  getAppConfigDir,
  getDataBaseDir,
  listSSHConfigAliasesFromLocalConfig,
} from "@orvlet/services/node";
import {
  buildOrvletToolEnvPassthroughEnv,
  resolveDynamicWorkflowModeHostEnv,
  sanitizeOrvletRuntimeEnv,
  ORVLET_AGENT_RUNTIME,
  ORVLET_APP_VERSION_ENV,
  ORVLET_DYNAMIC_WORKFLOW_MODE_ENV,
  ORVLET_ENV,
  ORVLET_PRODUCT_FLAVOR,
  ORVLET_RUNTIME_ENV_KEY,
  ORVLET_VERSION,
  type OrvletRuntimeEnv,
} from "@orvlet/shared";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { resolvePlatformKeyForPackagedApp } from "../../scripts/target-platform.mjs";
import { getElectronAppPath, isElectronAppPackaged } from "./desktopElectronApp.js";

// Resolve once before any window/process activation path; invalid acceptance configuration fails closed.
export const runtimeBackgroundAcceptance = resolveDesktopBackgroundAcceptance(process.env);

const isLocalDevelopmentRuntime = !isElectronAppPackaged();
export const desktopRuntimeEnv: OrvletRuntimeEnv = isLocalDevelopmentRuntime
  ? "development"
  : "production";
// Build-time flavor identity rather than ORVLET_ENV: ORVLET_PREVIEW_IDENTITY=1. The production backend build is the same as Preview,
// Requires a separate application name so the Electron data directory and Helper subdirectory can be installed in parallel with the official version.
const isPreviewPackagedRuntime = !isLocalDevelopmentRuntime && ORVLET_PRODUCT_FLAVOR === "preview";

function readRuntimeEnvOverride(name: string): string | undefined {
  return readDesktopIdentityOverride(process.env, name);
}

function isTruthyRuntimeEnvOverride(name: string): boolean {
  const value = readRuntimeEnvOverride(name)?.toLowerCase();
  return value === "1" || value === "true" || value === "yes" || value === "on";
}

// e2e runs the production build; by default it shares the Orvlet app name/userData with the official version,
// to prevent Electron from activating only one window after the single instance lock, which would leave Chromedriver unable to take over the test process.
// This allows the test identity to be isolated when running; normal desktop/Remote control routes keep the original default value.
const runtimeIdentity = resolveDesktopRuntimeIdentity({
  development: isLocalDevelopmentRuntime,
  preview: isPreviewPackagedRuntime,
  applicationName: readRuntimeEnvOverride("ORVLET_DESKTOP_APPLICATION_NAME"),
});
export const runtimeApplicationName = runtimeIdentity.applicationName;
// Electron's app.getPath("home") does not necessarily follow the test process HOME, so it is overridden.
// The e2e default workspace depends on the home path, so provide a clear override to avoid tests touching the developer's real ~/OrvletProject.
export const runtimeHomePath = readRuntimeEnvOverride("ORVLET_DESKTOP_HOME_DIR");
// Chromedriver manages Electron with a temporarily injected userData; under the e2e default route mode, appData cannot be read in advance during import.
export const shouldUseElectronDefaultUserDataPath = isTruthyRuntimeEnvOverride(
  "ORVLET_DESKTOP_USE_ELECTRON_DEFAULT_USER_DATA",
);
export const runtimeUserDataPath =
  readRuntimeEnvOverride("ORVLET_DESKTOP_USER_DATA_DIR") ??
  (shouldUseElectronDefaultUserDataPath
    ? undefined
    : join(getElectronAppPath("appData"), runtimeIdentity.storageName));
export const runtimeSessionDataPath =
  readRuntimeEnvOverride("ORVLET_DESKTOP_SESSION_DATA_DIR") ??
  (runtimeUserDataPath ? join(runtimeUserDataPath, "session") : undefined);
// Chromedriver uses a temporary --user-data-dir and waits for the DevToolsActivePort file in that directory.
// If e2e overrides userData/sessionData via app.setPath again, the port file will be written to another directory,
// causing Electron to start but WebDriver session creation to fail. After enabling test mode, point Chromedriver at that directory.
export const hostModulePath = join(import.meta.dirname, "../host/index.js");
export const schedulerModulePath = join(import.meta.dirname, "../scheduler/index.js");
export function getCredentialsDir() {
  return getAppConfigDir();
}

export type RemoteAssetDirs = Pick<
  ConnectOptions,
  "localAssetReleaseDir" | "remoteNodeRuntimeCacheDir" | "remoteNodeRuntimeDistBaseUrl"
>;

export async function isDockerDaemonAvailable(): Promise<boolean> {
  const { isDockerAvailable } = await import("@orvlet/server/remote");
  return isDockerAvailable();
}

export async function listAvailableWSLDistros() {
  const { listWSLDistros } = await import("@orvlet/server/remote");
  return listWSLDistros();
}

export async function listAvailableDockerContainers() {
  const { listDockerContainers } = await import("@orvlet/server/remote");
  return listDockerContainers();
}

export async function listSSHConfigAliases() {
  return await listSSHConfigAliasesFromLocalConfig();
}

function readDefinedProcessEnv(): Record<string, string> {
  const values: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value === "string") {
      values[key] = value;
    }
  }
  return values;
}

function resolveHostProcessNodeEnv(): OrvletRuntimeEnv {
  return desktopRuntimeEnv;
}

/** Directory, inside the packaged app's resources, that holds this version's remote asset release. */
export const PACKAGED_REMOTE_ASSET_RESOURCE_DIR = "remote-assets";

/** Folder under the app's user data that caches the pinned Node.js runtimes for remote hosts. */
export const REMOTE_NODE_RUNTIME_CACHE_DIR_NAME = "remote-runtimes";
/** Development-only replacement of the Node.js distribution URL (ignored by a packaged app). */
export const REMOTE_NODE_DIST_URL_ENV = "ORVLET_REMOTE_NODE_DIST_URL";

/**
 * Remote workspaces upload their runtime from this computer. A packaged app ships the release in its
 * resources (without Node.js runtimes); a development checkout uses the release built by
 * `pnpm prepare:remote-assets`. The Node.js runtime for a remote platform comes from the user-data
 * cache, filled on demand from the pinned official distribution (specs/ssh-remote-workspaces.md,
 * "Node.js runtime on demand"). Only an unpackaged run may replace that distribution URL.
 */
export function resolveRemoteAssetDirs(
  _options: { locale?: string } = {},
): RemoteAssetDirs {
  const packaged = isElectronAppPackaged();
  const releaseDir = packaged
    ? join(process.resourcesPath, PACKAGED_REMOTE_ASSET_RESOURCE_DIR)
    : join(import.meta.dirname, "../../remote-assets/releases", ORVLET_VERSION);
  const distOverride = packaged
    ? undefined
    : process.env[REMOTE_NODE_DIST_URL_ENV]?.trim() || undefined;
  // A missing directory is still passed on: the deploy then reports which file is missing and how to
  // prepare it, and a remote host that is already current connects without needing it.
  return {
    localAssetReleaseDir: releaseDir,
    remoteNodeRuntimeCacheDir: join(getElectronAppPath("userData"), REMOTE_NODE_RUNTIME_CACHE_DIR_NAME),
    ...(distOverride ? { remoteNodeRuntimeDistBaseUrl: distOverride } : {}),
  };
}

function resolveBundledOrvletAgentBinaryPath(): string | undefined {
  const runtime = ORVLET_AGENT_RUNTIME;
  const entrySegments = runtime.resolveEntrySegments(process.platform);
  const platformKey = resolvePlatformKeyForPackagedApp();
  const packaged = isElectronAppPackaged();
  const candidates = [
    packaged ? join(process.resourcesPath, runtime.bundledResourceDir, ...entrySegments) : null,
    // In development the working directory may be packages/desktop or the repository root, so both
    // are searched. A packaged app never uses them: it may be launched from any checkout, and this
    // path becomes the Host's agent binary (specs/standalone-desktop.md, "Agent and helper discovery").
    packaged
      ? null
      : join(process.cwd(), "bundled-agents", platformKey, runtime.bundledResourceDir, ...entrySegments),
    packaged
      ? null
      : join(
          process.cwd(),
          "packages",
          "desktop",
          "bundled-agents",
          platformKey,
          runtime.bundledResourceDir,
          ...entrySegments,
        ),
    join(
      import.meta.dirname,
      "../../bundled-agents",
      platformKey,
      runtime.bundledResourceDir,
      ...entrySegments,
    ),
  ].filter((candidate): candidate is string => Boolean(candidate));

  return candidates.find((candidate) => existsSync(candidate));
}

function resolveBundledRuntimeToolBinaryPath(
  toolDir: string,
  binaryName: string,
): string | undefined {
  const candidateBinaryName = binaryName;
  const candidates = [
    isElectronAppPackaged()
      ? join(process.resourcesPath, "tools", toolDir, candidateBinaryName)
      : null,
    join(
      import.meta.dirname,
      "../../bundled-tools",
      resolvePlatformKeyForPackagedApp(),
      toolDir,
      candidateBinaryName,
    ),
  ].filter((candidate): candidate is string => Boolean(candidate));

  return candidates.find((candidate) => existsSync(candidate));
}

function resolveBundledLarkCliBinaryPath(): string | undefined {
  return resolveBundledRuntimeToolBinaryPath("lark-cli", "lark-cli");
}

export function resolveBundledAgentBinaryPath(): string | undefined {
  return resolveBundledOrvletAgentBinaryPath();
}

function resolveHostProcessBinaryEnv(
  envVar: string,
  bundledPath: string | undefined,
): string | undefined {
  // The agent and app protocols are version-locked, so a packaged build must prefer the runtime it ships.
  // A leftover path exported by the user's shell may point at an incompatible build, so the
  // explicit path is used only when the bundled runtime is missing.
  if (bundledPath) {
    return bundledPath;
  }
  const explicitPath = process.env[envVar]?.trim();
  if (explicitPath && existsSync(explicitPath)) {
    return explicitPath;
  }
  return undefined;
}

export function buildHostProcessEnv() {
  const agentBinaryPath = resolveBundledAgentBinaryPath();
  const larkCliBinaryPath = resolveBundledLarkCliBinaryPath();
  const resolvedAgentBinaryPath = resolveHostProcessBinaryEnv(
    ORVLET_AGENT_RUNTIME.binaryEnvVar,
    agentBinaryPath,
  );
  const resolvedLarkCliBinaryPath = resolveHostProcessBinaryEnv(
    "ORVLET_LARK_CLI_BINARY",
    larkCliBinaryPath,
  );
  const videoHelperPath = join(isElectronAppPackaged() ? process.resourcesPath : join(import.meta.dirname, "../../resources"), "orvlet-engine", "orvlet-engine");
  const dataBaseDir = getDataBaseDir();
  const rawInheritedEnv = readDefinedProcessEnv();
  const packagedDesktop = isElectronAppPackaged();
  const inheritedEnv: Record<string, string> = {
    ...sanitizeOrvletRuntimeEnv(rawInheritedEnv),
    ...buildOrvletToolEnvPassthroughEnv(rawInheritedEnv),
  };
  const dynamicWorkflowModeHostEnv = resolveDynamicWorkflowModeHostEnv({
    inheritedValue: rawInheritedEnv[ORVLET_DYNAMIC_WORKFLOW_MODE_ENV],
    isPackaged: packagedDesktop,
  });
  // An empty result cannot overwrite the inherited value, so remove it first and then spread the
  // decision; without this a packaged build or an invalid dev value would reach the Host.
  delete inheritedEnv[ORVLET_DYNAMIC_WORKFLOW_MODE_ENV];

  return {
    ...inheritedEnv,
    // Orvlet No longer used when running NODE_ENV; It will be used by users shell, Package Manager and test framework reuse.
    // It is clear down here ORVLET_RUNTIME_ENV, and in hereditary environment NODE_ENV, avoid host/agent/Bash being contaminated.
    [ORVLET_RUNTIME_ENV_KEY]: resolveHostProcessNodeEnv(),
    // Pass down the build-time product environment so the main process and host agree on it; addresses are resolved independently.
    ORVLET_ENV,
    // Dynamic workflow development override: empty in packaged builds (the inherited value was removed above).
    ...dynamicWorkflowModeHostEnv,
    // Model request is default header by agent The process is constructed, the past is only inherited shell env This causes the desktop to not start app The version.
    // here from main The process is clearly downward, agent The child’s process is inherited host env You can then write a request header.
    [ORVLET_APP_VERSION_ENV]: ORVLET_VERSION,
    ...(dataBaseDir !== homedir() ? { ORVLET_DATA_BASE_DIR: dataBaseDir } : {}),
    ...(resolvedAgentBinaryPath ? { [ORVLET_AGENT_RUNTIME.binaryEnvVar]: resolvedAgentBinaryPath } : {}),
    ...(existsSync(videoHelperPath) ? { ORVLET_VIDEO_HELPER_PATH: videoHelperPath } : {}),
    ...(resolvedLarkCliBinaryPath ? { ORVLET_LARK_CLI_BINARY: resolvedLarkCliBinaryPath } : {}),
  };
}
