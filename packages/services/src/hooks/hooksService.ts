import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import type {
  Hook,
  HookEvent,
  SettingsDirectoryLocation,
  SettingsDirectorySource,
} from "@orvlet/shared";
import { inspectWorkspaceHookGrantIdentities } from "@orvlet/shared/managed-worktree";
import {
  buildWorkspaceHookBundleSnapshot,
  createWorkspaceHookSourceInput,
  readWorkspaceHookProjectSources,
  readWorkspaceHookScriptStates,
  resolveWorkspaceHookRuntimeRoot,
  workspaceHooksConfigSchema,
  type WorkspaceHookBundleSnapshotData,
  type WorkspaceHookSourceInput,
  type WorkspaceHooksConfig,
} from "@orvlet/shared/workspace-hook-discovery";
import { parseWorkspaceHookTrustStoreContent } from "@orvlet/shared/workspace-hook-trust-store-file";
import { createServiceLogger, type ServiceLogger } from "#src/logger/serviceLogger.js";
import { getDataBaseDir } from "#src/paths.js";
import { updateJsonObjectFile } from "#src/fs/atomicFileUtils.js";
import type { IHooksService } from "./hooks.js";
import {
  fromLegacyHooksConfig,
  fromProjectSnapshot,
  fromUserOrvletSource,
  resolveNextRootEnabled,
  toOrvletHooksEvents,
  type LegacyHooksConfig,
} from "./workspaceHookSettingsModel.js";

const SETTINGS_FILE = "settings.json";
const ORVLET_CONFIG_FILE = "config.json";
const HOOK_EVENTS: readonly HookEvent[] = [
  "SessionStart",
  "UserPromptSubmit",
  "PreToolUse",
  "PermissionRequest",
  "PostToolUse",
  "PostToolUseFailure",
  "Stop",
  "SubagentStop",
  "PreCompact",
  "SessionEnd",
  "Notification",
  "PreModelSwitch",
  "PostModelSwitch",
  "Interrupt",
  "PostCompact",
  "CwdChanged",
  "FileChanged",
  "InstructionsLoaded",
  "ConfigChange",
  "WorkspaceFolderAdded",
  "StopFailure",
  "TaskCreated",
  "ElicitationResult",
  "PermissionDenied",
  "AssistantDisplay",
];

interface OrvletConfigFile {
  hooks?: WorkspaceHooksConfig;
  [key: string]: unknown;
}

function resolveUserHomeDir(): string {
  const envHome = process.env.HOME?.trim();
  return envHome && envHome.length > 0 ? envHome : homedir();
}

function getRootDir(source: SettingsDirectorySource, workspacePath?: string): string {
  const baseDir = workspacePath ?? resolveUserHomeDir();
  if (source === "orvlet") {
    return workspacePath ? join(baseDir, ".orvlet") : join(baseDir, ".orvlet", "cli");
  }
  return join(baseDir, source === "agents" ? ".agents" : ".claude");
}

function getConfigPath(source: SettingsDirectorySource, workspacePath?: string): string {
  return join(
    getRootDir(source, workspacePath),
    source === "orvlet" ? ORVLET_CONFIG_FILE : SETTINGS_FILE,
  );
}

function buildLocation(
  source: SettingsDirectorySource,
  workspacePath?: string,
): SettingsDirectoryLocation {
  return {
    source,
    scope: workspacePath ? "project" : "user",
    directoryPath: getRootDir(source, workspacePath),
    ...(workspacePath ? { projectPath: workspacePath } : {}),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isHookEvent(value: string): value is HookEvent {
  return (HOOK_EVENTS as readonly string[]).includes(value);
}

function isNodeError(error: unknown, code: string): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error && error.code === code;
}

async function readJsonFile<T>(filePath: string): Promise<T | null> {
  try {
    if (!existsSync(filePath)) return null;
    const parsed = JSON.parse(await readFile(filePath, "utf8")) as unknown;
    return isRecord(parsed) ? (parsed as T) : null;
  } catch {
    return null;
  }
}

async function readUserOrvletSource(): Promise<WorkspaceHookSourceInput | undefined> {
  const path = getConfigPath("orvlet");
  const config = await readJsonFile<Record<string, unknown>>(path);
  const parsed = workspaceHooksConfigSchema.safeParse(config?.hooks);
  if (!parsed.success) return undefined;
  return {
    ...createWorkspaceHookSourceInput({
      path,
      workingDirectory: resolveUserHomeDir(),
      hooks: parsed.data,
      discoveryOrder: 0,
      explicitProjectConfig: true,
    }),
    editable: true,
  };
}

async function loadLegacyHooksFromLocation(
  source: "agents" | "claude",
  workspacePath?: string,
): Promise<Hook[]> {
  return fromLegacyHooksConfig({
    legacyConfig: await readJsonFile<LegacyHooksConfig>(getConfigPath(source, workspacePath)),
    location: buildLocation(source, workspacePath),
    isHookEvent,
  });
}

/**
 * Read the persisted workspace hook trust digest and aggregation.
 *
 * The whole function cannot be wrapped in `try { ... } catch { return new Set(); }`:
 * a corrupted document / unreadable file and "no trust record" cannot be distinguished, giving zero diagnostics. Root cause: when a trust store read fails,
 * the caller can only mark all its hooks as `pending_trust` ("needs review"), while the runtime side
 * detects the trust store as corrupt and hard-stops with `blocked_untrusted` - the user sees an audit entry
 * and approves anyway, but the runtime allows none of it. This is a display/behavior (both sides fail-closed) divergence.
 *
 * Local field checks written by hand (`isRecord` + digest rules) and the runtime/adapters
 * full strict-schema conclusion are incompatible - "JSON is legal but structurally illegal" (missing schemaVersion,
 * an illegal decision, illegal time tags, unknown fields, etc.) will be treated as reliable by the local layer, while the runtime judges it
 * corrupt and blocks everything; the UI shows "trusted" while the Hook never runs. Trust storage is a task boundary; all consumers
 * must reach the same conclusion on the same document: change the shared
 * parseWorkspaceHookTrustStoreContent (a contracts-schema unified authority is in progress),
 * any parse failure is corrupt + fail-closed, returning no partial digest.
 *
 * Note: storage-directory resolution (`storage.dir` of `~/`, relative paths) and the runtime side's
 * resolveWorkspaceHookTrustStorePath (adapters) logic is equal, but each is implemented separately - in the services
 * architecture there is no reverse dependency on adapters; unification must fall down to the shared layer; this is only recorded as duplication.
 */
async function readPersistentWorkspaceHookTrustDigests(
  identities: readonly string[],
  logger: ServiceLogger,
): Promise<{ digests: Set<string>; corrupt: boolean }> {
  const userConfig = (await readJsonFile<Record<string, unknown>>(getConfigPath("orvlet"))) ?? {};
  const storage = isRecord(userConfig.storage) ? userConfig.storage : {};
  const configured = typeof storage.dir === "string" ? storage.dir.trim() : "";
  const home = resolveUserHomeDir();
  const storageRoot = configured
    ? configured.startsWith("~/")
      ? join(home, configured.slice(2))
      : isAbsolute(configured)
        ? resolve(configured)
        : resolve(home, configured)
    : join(home, ".orvlet");
  const trustFilePath = join(storageRoot, "security", "workspace-hook-trust-v1.json");

  // Async read + ENOENT difference: no need for an existsSync pre-check — sync calls will block the service
  // Between the thread and the "check" → read there is a TOCTOU window; readFile's ENOENT is itself
  // Authoritative "document does not exist" signal.
  let content: string;
  try {
    content = await readFile(trustFilePath, "utf8");
  } catch (error) {
    if (isNodeError(error, "ENOENT")) {
      // Document does not exist ⇒ treat as no record, return empty and not signed-corrupt.
      return { digests: new Set<string>(), corrupt: false };
    }
    // The services layer called console.warn directly; it cannot reach the unified service log file, nor can it
    // be injected into the test sink. A ServiceLogger can be injected; for this low frequency, downgrade it and use warn.
    logger.warn(
      undefined,
      "Workspace Hook Trust store Not read, already fail-closed Ignoring all permanent trust records",
      {
        path: trustFilePath,
        error: error instanceof Error ? error.message : String(error),
      },
    );
    return { digests: new Set<string>(), corrupt: true };
  }

  // JSON syntax errors and schema validation failures corrupt it (as judged by runtime/adapters).
  const parsedStore = parseWorkspaceHookTrustStoreContent(content);
  if (parsedStore.status === "invalid") {
    logger.warn(
      undefined,
      "Workspace Hook Trust store The structure does not match schema, already fail-closed Ignoring all permanent trust records",
      { path: trustFilePath },
    );
    return { digests: new Set<string>(), corrupt: true };
  }

  const digests = new Set<string>(
    parsedStore.file.records
      .filter((record) => identities.includes(record.workspaceIdentity))
      .map((record) => record.hookDeclarationDigest),
  );
  return { digests, corrupt: false };
}

async function loadHooksImpl(
  params: {
    workspaceIdentity?: string;
    workspacePath: string;
  },
  logger: ServiceLogger,
  dataBaseDir?: string,
): Promise<{
  hooks: Hook[];
  hooksEnabled: boolean;
  workspaceHookSnapshot?: WorkspaceHookBundleSnapshotData;
}> {
  const workspacePath = resolve(params.workspacePath);
  const workspaceIdentity = params.workspaceIdentity?.trim() || workspacePath;
  // Trust identity is used only for looking up persistent trust records: local managed worktrees
  // inherit their verified source repository's trust, while remote workspaces stay isolated.
  const identities = await inspectWorkspaceHookGrantIdentities(
    {
      workspacePath,
      workspaceIdentity: params.workspaceIdentity,
      dataBaseDir: dataBaseDir ?? getDataBaseDir(),
    },
    resolveUserHomeDir(),
  );
  const [{ sources: projectSources }, userSource] = await Promise.all([
    readWorkspaceHookProjectSources({ workingDirectory: workspacePath }),
    readUserOrvletSource(),
  ]);
  const runtimeRoot = resolveWorkspaceHookRuntimeRoot([
    userSource?.hooks,
    ...projectSources.map((source) => source.hooks),
  ]);
  const workspaceHookSnapshot = buildWorkspaceHookBundleSnapshot({
    workspaceIdentity,
    workspacePath,
    sources: projectSources,
    runtimeRoot,
    scriptStates: await readWorkspaceHookScriptStates({ workspacePath, sources: projectSources }),
  });
  const persistentTrust = await readPersistentWorkspaceHookTrustDigests(identities, logger);
  const persistentTrustedDigests = persistentTrust.digests;
  const hooks = [
    ...fromProjectSnapshot({
      sources: projectSources,
      snapshot: workspaceHookSnapshot,
      workspaceIdentity,
      workspacePath,
      persistentTrustedDigests,
    }),
    ...(await loadLegacyHooksFromLocation("agents", workspacePath)),
    ...(await loadLegacyHooksFromLocation("claude", workspacePath)),
    ...fromUserOrvletSource({
      source: userSource,
      runtimeRoot,
      workspacePath,
      location: buildLocation("orvlet"),
    }),
    ...(await loadLegacyHooksFromLocation("agents")),
    ...(await loadLegacyHooksFromLocation("claude")),
  ];
  return {
    hooks,
    hooksEnabled: hooks.some((hook) => hook.enabled),
    ...(workspaceHookSnapshot ? { workspaceHookSnapshot } : {}),
    ...(persistentTrust.corrupt ? { trustStoreCorrupt: true } : {}),
  };
}

/**
 * Updates only the `hooks` field atomically; fails closed if the existing config file is corrupt
 * or unreadable instead of falling back to `{}` and wiping unrelated settings.
 */
async function writeOrvletHooksConfig(
  workspacePath: string | undefined,
  hooks: Hook[],
): Promise<void> {
  await updateJsonObjectFile(getConfigPath("orvlet", workspacePath), (current) => {
    const existingConfig = current as OrvletConfigFile;
    const enabled = resolveNextRootEnabled(existingConfig.hooks?.enabled, hooks);
    return {
      ...existingConfig,
      hooks: {
        ...existingConfig.hooks,
        ...(enabled !== undefined ? { enabled } : {}),
        events: toOrvletHooksEvents(hooks),
      },
    };
  });
}

async function saveHooksImpl(params: {
  workspaceIdentity?: string;
  workspacePath: string;
  hooks: Hook[];
}): Promise<void> {
  const currentProjectConfigPath = resolve(params.workspacePath, ".orvlet", "config.json");
  const userHooks = params.hooks.filter(
    (hook) =>
      hook.editable !== false &&
      (!hook.location || (hook.location.source === "orvlet" && hook.location.scope === "user")),
  );
  const projectHooks = params.hooks.filter(
    (hook) =>
      hook.editable !== false &&
      hook.location?.source === "orvlet" &&
      hook.location.scope === "project" &&
      (!hook.configuredState ||
        resolve(hook.configuredState.sourcePath) === currentProjectConfigPath),
  );
  await writeOrvletHooksConfig(undefined, userHooks);
  await writeOrvletHooksConfig(params.workspacePath, projectHooks);
}

export function createHooksService(
  options: {
    logger?: ServiceLogger;
    dataBaseDir?: string;
    grantWorkspaceHookTrust?: NonNullable<IHooksService["grantWorkspaceHookTrust"]>;
  } = {},
): IHooksService {
  const logger = options.logger ?? createServiceLogger("hooks-service");
  return {
    loadHooks: (params) => loadHooksImpl(params, logger, options.dataBaseDir),
    saveHooks: saveHooksImpl,
    ...(options.grantWorkspaceHookTrust
      ? { grantWorkspaceHookTrust: options.grantWorkspaceHookTrust }
      : {}),
  };
}
