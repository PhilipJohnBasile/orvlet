import { isPackagedOrvletInstall, managedFileOverride } from "./managed-file-override.js";
import {
  FAIL_CLOSED_MANAGED_REQUIREMENTS,
  NO_MANAGED_REQUIREMENTS,
  parseManagedRequirementsText,
  type ManagedRequirementsState,
} from "./managed-requirements.js";
import {
  readManagedPolicySources,
  readManagedPolicySourcesSync,
  managedRequirementsFilePaths,
  type ManagedPolicySources,
} from "./managed-policy-node.js";
import {
  mergeRestrictedProfileRequirements,
  restrictedProfileRequirements,
  type RestrictedProfileState,
} from "./restricted-profile.js";
import {
  loadRestrictedProfileState,
  loadRestrictedProfileStateSync,
  restrictedProfileHome,
} from "./restricted-profile-node.js";

export { isPackagedOrvletInstall, managedFileOverride } from "./managed-file-override.js";

/** Candidate locations, checked in order; the first that exists is used (specs/managed-policy.md). */
export function managedRequirementsCandidatePaths(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  packaged: boolean = isPackagedOrvletInstall(),
): string[] {
  return managedRequirementsFilePaths(env, platform, packaged);
}

function requirementsStateFromSources(sources: ManagedPolicySources): ManagedRequirementsState {
  if (sources.kind === "refused") {
    return { requirements: FAIL_CLOSED_MANAGED_REQUIREMENTS, filePath: sources.profilePath, error: sources.refusal };
  }
  const source = sources.requirements;
  if (!source) return sources.kind === "profile" ? NO_MANAGED_REQUIREMENTS : NO_MANAGED_REQUIREMENTS;
  if (source.text === undefined) {
    return { requirements: FAIL_CLOSED_MANAGED_REQUIREMENTS, filePath: source.path, error: "The managed requirements file could not be read." };
  }
  const parsed = parseManagedRequirementsText(source.text);
  return parsed.ok
    ? { requirements: parsed.requirements, filePath: source.path }
    : { requirements: FAIL_CLOSED_MANAGED_REQUIREMENTS, filePath: source.path, error: parsed.error };
}

/**
 * Reads the managed requirements from the file or the device-level configuration profile. No source
 * means no requirements. A source that exists but cannot be read or parsed, or a profile together
 * with a policy file, fails closed (least permissive requirements) and reports the error.
 */
export async function loadAdministratorRequirements(
  options: { env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform } = {},
): Promise<ManagedRequirementsState> {
  return requirementsStateFromSources(await readManagedPolicySources(options));
}

/**
 * Synchronous variant for the agent's configuration factory, which already reads its configuration
 * files synchronously (apps/orvlet-cli/packages/adapters/src/config/config-factory.ts). Same result
 * rules as {@link loadAdministratorRequirements}. Do not use from the desktop Host or renderer.
 */
export function loadAdministratorRequirementsSync(
  options: { env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform } = {},
): ManagedRequirementsState {
  return requirementsStateFromSources(readManagedPolicySourcesSync(options));
}

/**
 * The requirements that apply on this machine: the administrator's, narrowed by the restricted
 * profile when it is active (specs/restricted-profile.md). `administrator` keeps the file's own
 * requirements (for saving the user's settings, which the profile never rewrites) and
 * `restrictedProfile` the profile state. Every enforcement point reads this, so the profile and
 * the administrator's file share one decision path.
 */
export async function loadManagedRequirements(
  options: { env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform; now?: number } = {},
): Promise<ManagedRequirementsState> {
  const administrator = await loadAdministratorRequirements(options);
  const restrictedProfile = await loadRestrictedProfileState({
    home: restrictedProfileHome(options.env ?? process.env),
    managed: administrator.requirements?.restrictedProfile ?? null,
  });
  return combineRequirements(administrator, restrictedProfile, options.now);
}

/** Synchronous variant of {@link loadManagedRequirements} for the agent's configuration factory. */
export function loadManagedRequirementsSync(
  options: { env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform; now?: number } = {},
): ManagedRequirementsState {
  const administrator = loadAdministratorRequirementsSync(options);
  const restrictedProfile = loadRestrictedProfileStateSync({
    home: restrictedProfileHome(options.env ?? process.env),
    managed: administrator.requirements?.restrictedProfile ?? null,
  });
  return combineRequirements(administrator, restrictedProfile, options.now);
}

function combineRequirements(
  administrator: ManagedRequirementsState,
  restrictedProfile: RestrictedProfileState,
  now: number = Date.now(),
): ManagedRequirementsState {
  if (!restrictedProfile.active) return { ...administrator, administrator: administrator.requirements, restrictedProfile };
  return {
    ...administrator,
    requirements: mergeRestrictedProfileRequirements(administrator.requirements, restrictedProfileRequirements(restrictedProfile, now)),
    administrator: administrator.requirements,
    restrictedProfile,
  };
}

/** The restricted profile of this machine with the administrator's part applied. */
export async function loadEffectiveRestrictedProfile(
  options: { env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform } = {},
): Promise<RestrictedProfileState> {
  const administrator = await loadAdministratorRequirements(options);
  return loadRestrictedProfileState({
    home: restrictedProfileHome(options.env ?? process.env),
    managed: administrator.requirements?.restrictedProfile ?? null,
  });
}
