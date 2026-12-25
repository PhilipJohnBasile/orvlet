import { readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import type { AppSettings, AppSettingsPatch } from "@orvlet/shared";
import { managedFileOverride } from "@orvlet/shared/managed-requirements-node";
import { analyzeManagedSettings, applyableManagedSettings } from "@orvlet/shared/managed-policy";
import { managedSettingsCandidatePaths, readManagedPolicySources } from "@orvlet/shared/managed-policy-node";

/**
 * Resolve the system-level managed policy file path (MDM).
 * Supports explicit environment variable override ORVLET_MANAGED_POLICY_FILE,
 * falling back to platform standard admin configuration paths.
 */
export function resolveManagedPolicyFilePath(customPath?: string): string | undefined {
  // The environment override is for development and tests; a packaged app ignores it.
  const envPath = customPath?.trim() || managedFileOverride(process.env, "ORVLET_MANAGED_POLICY_FILE");
  if (envPath && envPath.length > 0) {
    return envPath;
  }
  return managedSettingsCandidatePaths().find((candidate) => existsSync(candidate));
}

export interface ManagedPolicyResult {
  /** Locked values: always win over the user's choice. */
  policy: Partial<AppSettings>;
  managedKeys: (keyof AppSettings)[];
  /** Administrator defaults (`{ "value": ..., "locked": false }`): used until the user chooses. */
  defaults: Partial<AppSettings>;
  defaultKeys: (keyof AppSettings)[];
  filePath?: string;
  /** Set when the policy was refused (a profile together with a file): the Host stops startup. */
  error?: string;
}

const EMPTY_POLICY: Omit<ManagedPolicyResult, "filePath"> = { policy: {}, managedKeys: [], defaults: {}, defaultKeys: [] };


/**
 * Load and validate admin-locked settings from the system managed policy file.
 */
export async function loadManagedPolicySettings(customPath?: string): Promise<ManagedPolicyResult> {
  let text: string | undefined;
  let filePath: string | undefined;
  if (customPath?.trim()) {
    filePath = customPath.trim();
    text = await readFile(filePath, "utf-8").catch(() => undefined);
  } else {
    const sources = await readManagedPolicySources();
    if (sources.kind === "refused") return { ...EMPTY_POLICY, filePath: sources.profilePath, error: sources.refusal };
    text = sources.settings?.text;
    filePath = sources.settings?.path;
  }
  if (text === undefined) return { ...EMPTY_POLICY, filePath };
  try {
    const analysis = analyzeManagedSettings(JSON.parse(text));
    const { policy, defaults } = applyableManagedSettings(analysis);
    return {
      policy: policy as Partial<AppSettings>,
      managedKeys: Object.keys(policy) as (keyof AppSettings)[],
      defaults: defaults as Partial<AppSettings>,
      defaultKeys: Object.keys(defaults) as (keyof AppSettings)[],
      filePath,
    };
  } catch {
    return { ...EMPTY_POLICY, filePath };
  }
}

/**
 * Applies administrator defaults to settings the user has not chosen: a key stored in the user's
 * settings file keeps the user's value. Returns the keys that took a default.
 */
export function applyManagedDefaults(
  settings: AppSettings,
  defaults: Partial<AppSettings>,
  storedKeys: ReadonlySet<string>,
): { settings: AppSettings; defaultedKeys: (keyof AppSettings)[] } {
  const defaultedKeys = (Object.keys(defaults) as (keyof AppSettings)[]).filter(
    (key) => !storedKeys.has(key) && defaults[key] !== undefined,
  );
  if (defaultedKeys.length === 0) return { settings, defaultedKeys };
  const effective = { ...settings };
  for (const key of defaultedKeys) (effective as Record<string, unknown>)[key] = defaults[key];
  return { settings: effective, defaultedKeys };
}

/**
 * Overlays admin-managed policy values onto effective user settings.
 */
export function applyManagedPolicy(
  settings: AppSettings,
  managedPolicy: Partial<AppSettings>,
): { settings: AppSettings; lockedKeys: (keyof AppSettings)[] } {
  const managedKeys = Object.keys(managedPolicy) as (keyof AppSettings)[];
  if (managedKeys.length === 0) {
    return { settings, lockedKeys: [] };
  }

  const effective = { ...settings };
  for (const key of managedKeys) {
    const value = managedPolicy[key];
    if (value !== undefined) {
      (effective as Record<string, unknown>)[key] = value;
    }
  }

  return { settings: effective, lockedKeys: managedKeys };
}

/**
 * Filters out keys that are locked by administrative MDM policy from a user mutation patch.
 */
export function stripManagedKeysFromPatch(
  patch: AppSettingsPatch,
  managedKeys: (keyof AppSettings)[],
): AppSettingsPatch {
  if (managedKeys.length === 0) {
    return patch;
  }

  const sanitized = { ...patch };
  for (const key of managedKeys) {
    delete (sanitized as Record<string, unknown>)[key];
  }

  return sanitized;
}

// Restrictions on permission modes, sandbox modes and MCP servers are managed requirements
// (packages/shared/src/managed-requirements.ts, specs/managed-policy.md), not fixed settings.
