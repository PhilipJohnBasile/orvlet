/**
 * Settings copied to a remote host (specs/remote-settings-sync.md). An allowlist of groups of
 * settings that the remote Host itself uses; everything else is machine-local and never copied.
 * Pure: no I/O. The caller reads both hosts' settings and sends the returned patch to the remote
 * Host's `setting.update`.
 */
import type { AppSettings } from "./protocol.js";
import type { AppSettingsPatch } from "./validationAppSettings.js";
import { submoduleInitSettingsSchema } from "./worktree-submodule-init.js";
import { isLoopbackHost } from "./offline-mode.js";

export const REMOTE_SETTINGS_SYNC_GROUPS = [
  "agentBehavior",
  "webSearch",
  "promptInjection",
  "gitWorktrees",
  "outputStyle",
] as const;
export type RemoteSettingsSyncGroup = (typeof REMOTE_SETTINGS_SYNC_GROUPS)[number];

/** Top-level settings of the Agent behavior group. */
export const AGENT_BEHAVIOR_SETTING_KEYS = [
  "askUserQuestionAutoResolutionEnabled",
  "autoCompactThresholdPercent",
  "autoCompactStrategy",
  "attachmentTokenBudget",
  "contextHandoffMaxChars",
  "memoryEnabled",
  "memoryAutoRecallEnabled",
  "historyPersistence",
  "nativeSearchEnhancementsEnabled",
  "dynamicWorkflowsEnabled",
] as const satisfies readonly (keyof AppSettings & keyof AppSettingsPatch)[];

/** One setting that would change on the remote host. */
export interface RemoteSettingsChange {
  group: RemoteSettingsSyncGroup;
  /** Dotted setting path, for example `webSearch.backend`. */
  key: string;
  remote: unknown;
  local: unknown;
}

type Settings = Partial<AppSettings>;
type Record_ = Record<string, unknown>;

function isRecord(value: unknown): value is Record_ {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function same(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function loopbackUrl(value: unknown): boolean {
  if (typeof value !== "string") return false;
  try {
    return isLoopbackHost(new URL(value).hostname);
  } catch {
    return false;
  }
}

/** The portable fields of each nested setting, and the machine-local ones the remote keeps. */
function portableWebSearch(local: unknown): Record_ {
  if (!isRecord(local)) return {};
  const out: Record_ = {};
  // The provider endpoint lives in this Mac's provider file, so that backend is never copied.
  if (local.backend !== undefined && local.backend !== "provider") out.backend = local.backend;
  if (local.useProviderSearch !== undefined) out.useProviderSearch = local.useProviderSearch;
  // A SearXNG on this Mac's loopback address means nothing on the remote host.
  if (typeof local.searxngUrl === "string" && !loopbackUrl(local.searxngUrl)) out.searxngUrl = local.searxngUrl;
  // savedKeys is credential metadata of this Mac's credential store: never copied.
  return out;
}

function portableGitWorkflow(local: unknown): Record_ {
  if (!isRecord(local)) return {};
  const out: Record_ = { ...local };
  // A folder on this Mac.
  delete out.worktreeRootDirectory;
  // Commands that run on this Mac (row 3080): never sent to another Host.
  delete out.workspaceProviders;
  delete out.projectWorkspaceProviders;
  // Project identities belong to the destination Host, even when stored on this Mac as remote IDs.
  const modern = submoduleInitSettingsSchema.safeParse(local.submoduleInitForNewWorktrees);
  if (modern.success) {
    out.submoduleInitForNewWorktrees = { mode: modern.data.mode };
  } else if (typeof local.initSubmodulesForNewWorktrees === "boolean") {
    out.submoduleInitForNewWorktrees = { mode: local.initSubmodulesForNewWorktrees ? "recursive" : "skip" };
  } else {
    delete out.submoduleInitForNewWorktrees;
  }
  return out;
}

function portableOutputStyle(local: unknown): Record_ {
  if (!isRecord(local) || local.defaultStyleId === undefined) return {};
  return { defaultStyleId: local.defaultStyleId };
}

/**
 * The patch that makes the chosen groups on the remote host match this Mac. Nested settings are
 * merged over the remote's own value so its machine-local fields survive. A setting not set on
 * this Mac is not sent. Returns the patch and the changes it makes (for the dialog).
 */
export function buildRemoteSettingsPatch(
  local: Settings,
  remote: Settings,
  groups: readonly RemoteSettingsSyncGroup[] = REMOTE_SETTINGS_SYNC_GROUPS,
): { patch: Partial<AppSettings>; changes: RemoteSettingsChange[] } {
  const patch: Record_ = {};
  const changes: RemoteSettingsChange[] = [];
  const chosen = new Set(groups);
  const localRecord = local as Record_;
  const remoteRecord = remote as Record_;

  if (chosen.has("agentBehavior")) {
    for (const key of AGENT_BEHAVIOR_SETTING_KEYS) {
      const value = localRecord[key];
      if (value === undefined || same(value, remoteRecord[key])) continue;
      patch[key] = value;
      changes.push({ group: "agentBehavior", key, remote: remoteRecord[key], local: value });
    }
  }
  const nested: Array<[RemoteSettingsSyncGroup, string, (value: unknown) => Record_]> = [
    ["webSearch", "webSearch", portableWebSearch],
    ["promptInjection", "promptInjection", (value) => (isRecord(value) ? { ...value } : {})],
    ["gitWorktrees", "gitWorkflow", portableGitWorkflow],
    ["outputStyle", "outputStyle", portableOutputStyle],
  ];
  for (const [group, key, portable] of nested) {
    if (!chosen.has(group)) continue;
    const fields = portable(localRecord[key]);
    const remoteValue = isRecord(remoteRecord[key]) ? (remoteRecord[key] as Record_) : {};
    if (key === "gitWorkflow" && isRecord(fields.submoduleInitForNewWorktrees)) {
      fields.submoduleInitForNewWorktrees = {
        ...(isRecord(remoteValue.submoduleInitForNewWorktrees) ? remoteValue.submoduleInitForNewWorktrees : {}),
        ...fields.submoduleInitForNewWorktrees,
      };
    }
    const changed = Object.entries(fields).filter(([field, value]) => !same(value, remoteValue[field]));
    if (changed.length === 0) continue;
    patch[key] = { ...remoteValue, ...fields };
    for (const [field, value] of changed) {
      changes.push({ group, key: `${key}.${field}`, remote: remoteValue[field], local: value });
    }
  }
  return { patch: patch as Partial<AppSettings>, changes };
}

/** The settings calls this sync needs (a Host's `setting.get` / `setting.update`). */
export interface RemoteSettingsSyncPort {
  get(): Promise<Partial<AppSettings>>;
  update(patch: Partial<AppSettings>): Promise<void>;
}

/**
 * Reads both hosts, sends one patch to the remote host and returns what changed. Nothing is sent
 * when nothing differs. The remote host is the only one written.
 */
export async function syncSettingsToRemoteHost(input: {
  local: Pick<RemoteSettingsSyncPort, "get">;
  remote: RemoteSettingsSyncPort;
  groups?: readonly RemoteSettingsSyncGroup[];
}): Promise<RemoteSettingsChange[]> {
  const [localSettings, remoteSettings] = await Promise.all([input.local.get(), input.remote.get()]);
  const { patch, changes } = buildRemoteSettingsPatch(localSettings, remoteSettings, input.groups);
  if (changes.length > 0) await input.remote.update(patch);
  return changes;
}
