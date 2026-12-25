// Which discovered extensions may run (specs/extensions.md, "Sources" and "Settings file"):
// settings, explicit folder trust and the approved source hash of project extensions.
import { folderTrustKey } from "@orvlet/shared/folder-trust";
import {
  isExtensionModelProviderAllowed,
  type ExtensionSettingsEntry,
} from "@orvlet/shared/extension-settings";
import type { OrvletExtensionStatus } from "@orvlet/shared";
import {
  evaluateExtensionAllowlist,
  extensionAllowlistCandidate,
  type ExtensionAllowlistPolicy,
} from "@orvlet/shared/extension-allowlist";
import { readExtensionAllowlistPolicy } from "@orvlet/shared/node";
import {
  discoverExtensionCandidates,
  readExtensionSourceFiles,
  type ExtensionCandidate,
  type ExtensionSourceFiles,
} from "./discovery.js";
import { describeError } from "./loader.js";
import {
  isFolderExplicitlyTrusted,
  projectExtensionsDirectory,
  readExtensionSettings,
  resolveExtensionPaths,
  type ExtensionPaths,
} from "./settings-store.js";

export interface SelectionInput {
  env?: NodeJS.ProcessEnv;
  workspacePath: string;
  workspaceIdentity?: string;
  plugins: ReadonlyArray<{ id: string; rootPath: string; enabled: boolean }>;
  paths?: ExtensionPaths;
}

export interface SelectedExtension {
  candidate: ExtensionCandidate;
  sources?: ExtensionSourceFiles;
  status: OrvletExtensionStatus;
  enabled: boolean;
  allowToolInterception: boolean;
  /** Why it cannot load, when it cannot. */
  error?: string;
  /** Why the extension allowlist blocks it (status `blocked`). */
  blockedReason?: string;
  /**
   * Model provider grants (specs/extensions-model-providers.md, "Consent"): `allowed` reports
   * whether a provider id is allowed for this exact source, `changed` whether it was allowed for an
   * earlier source. Nothing is allowed without readable sources or with an unreadable settings file.
   */
  modelProviderGrants: ModelProviderGrants;
}

export interface ModelProviderGrants {
  allowed(providerId: string): boolean;
  changed(providerId: string): boolean;
}

const NO_MODEL_PROVIDER_GRANTS: ModelProviderGrants = Object.freeze({
  allowed: () => false,
  changed: () => false,
});

function modelProviderGrantsFor(
  entry: ExtensionSettingsEntry,
  sources: ExtensionSourceFiles | undefined,
  settingsError: string | undefined,
): ModelProviderGrants {
  if (settingsError || !sources || !entry.modelProviders) return NO_MODEL_PROVIDER_GRANTS;
  const hash = sources.hash;
  return Object.freeze({
    allowed: (providerId: string) => isExtensionModelProviderAllowed(entry, providerId, hash),
    changed: (providerId: string) => {
      const grant = entry.modelProviders?.[providerId];
      return grant !== undefined && grant.approvedHash !== hash;
    },
  });
}

export interface Selection {
  extensions: SelectedExtension[];
  paths: ExtensionPaths;
  projectDirectory?: string;
  folderTrusted: boolean;
  settingsError?: string;
}

export async function selectExtensions(input: SelectionInput): Promise<Selection> {
  const paths = input.paths ?? resolveExtensionPaths(input.env);
  const key = folderTrustKey({
    workspacePath: input.workspacePath,
    ...(input.workspaceIdentity ? { workspaceIdentity: input.workspaceIdentity } : {}),
  });
  const folderTrusted = key ? await isFolderExplicitlyTrusted(paths.folderTrustFile, key) : false;
  const projectDirectory = projectExtensionsDirectory(input.workspacePath);
  const settings = await readExtensionSettings(paths.settingsFile);
  // Startup enforcement of the extension allowlist (specs/extension-allowlist.md).
  const allowlist: ExtensionAllowlistPolicy = await readExtensionAllowlistPolicy(paths.allowlistFile);
  const candidates = await discoverExtensionCandidates({
    userDirectory: paths.userDirectory,
    projectDirectory,
    plugins: input.plugins.filter((plugin) => plugin.enabled),
  });
  const extensions: SelectedExtension[] = [];
  for (const candidate of candidates) {
    const entry: ExtensionSettingsEntry = settings.file.entries[candidate.id] ?? {};
    const allowToolInterception = !settings.error && entry.allowToolInterception === true;
    if (candidate.error) {
      extensions.push({
        candidate,
        status: "failed",
        enabled: false,
        allowToolInterception,
        error: candidate.error,
        modelProviderGrants: NO_MODEL_PROVIDER_GRANTS,
      });
      continue;
    }
    let sources: ExtensionSourceFiles | undefined;
    try {
      sources = await readExtensionSourceFiles(candidate);
    } catch (error) {
      extensions.push({
        candidate,
        status: "failed",
        enabled: false,
        allowToolInterception,
        error: describeError(error),
        modelProviderGrants: NO_MODEL_PROVIDER_GRANTS,
      });
      continue;
    }
    const modelProviderGrants = modelProviderGrantsFor(entry, sources, settings.error);
    if (candidate.source === "project") {
      const enabled = !settings.error && entry.enabled === true;
      if (!folderTrusted) {
        extensions.push({ candidate, sources, status: "needs-folder-trust", enabled, allowToolInterception, modelProviderGrants });
      } else if (!enabled) {
        extensions.push({ candidate, sources, status: "needs-enabling", enabled: false, allowToolInterception, modelProviderGrants });
      } else if (entry.approvedHash !== sources.hash) {
        extensions.push({ candidate, sources, status: "changed", enabled, allowToolInterception, modelProviderGrants });
      } else {
        extensions.push(
          allowlisted(
            { candidate, sources, status: "loaded", enabled: true, allowToolInterception, modelProviderGrants },
            allowlist,
          ),
        );
      }
      continue;
    }
    const enabled = entry.enabled !== false;
    extensions.push(
      allowlisted(
        { candidate, sources, status: enabled ? "loaded" : "off", enabled, allowToolInterception, modelProviderGrants },
        allowlist,
      ),
    );
  }
  return {
    extensions,
    paths,
    projectDirectory,
    folderTrusted,
    ...(settings.error ? { settingsError: settings.error } : {}),
  };
}

/** An extension that would load is blocked when the allowlist refuses it; the reason is kept. */
function allowlisted(selected: SelectedExtension, policy: ExtensionAllowlistPolicy): SelectedExtension {
  if (selected.status !== "loaded") return selected;
  const decision = evaluateExtensionAllowlist(
    policy,
    extensionAllowlistCandidate(selected.candidate.id, selected.candidate.path),
  );
  return decision.allowed ? selected : { ...selected, status: "blocked", blockedReason: decision.reason };
}
