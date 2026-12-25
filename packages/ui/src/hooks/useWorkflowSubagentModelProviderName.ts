import { useMemo } from "react";
import type { OrvletConfigOption } from "@orvlet/shared";
import { selectWorkspaceOrvletState, useOrvletSessionStore } from "@/store/orvletSessionStore.js";

/**
 * The sub-agent model provider The list of models from: session
 * (workspace configOptions by R category === "model" The one has already brought
 * `modelProviderId` / `modelProviderName`, You don’t have to open a second letter provider The catalogue.
 *
 * Only give**The name**, not to give id: `modelProviderName` in no providerLabel Time will return providerId itself
 * (see orvletSessionSettingsToConfigOptions), that "name" is not here —
 * never appear on the screen providerId (the team's meal is one UUID).
 */
function workflowSubagentProviderNameLookup(
  configOptions: readonly OrvletConfigOption[] | null | undefined,
): ((providerId: string) => string | undefined) | undefined {
  const entries = configOptions?.find((option) => option.category === "model")?.options;
  if (entries === undefined) {
    return undefined;
  }
  const names = new Map<string, string>();
  for (const entry of entries) {
    const providerId = entry.modelProviderId?.trim();
    const providerName = entry.modelProviderName?.trim();
    if (!providerId || !providerName || providerName === providerId) {
      continue;
    }
    if (!names.has(providerId)) {
      names.set(providerId, providerName);
    }
  }
  return names.size === 0 ? undefined : (providerId: string) => names.get(providerId);
}

/**
 * The table above hook form. workspacePath absence (the host does not
 * give the area of action) means no search for the function — the rules
 * are back naked modelId, this is intentionally the bottom, not the
 * defect.
 */
export function useWorkflowSubagentModelProviderName(
  workspacePath: string | undefined,
  workspaceIdentity?: string,
): ((providerId: string) => string | undefined) | undefined {
  const configOptions = useOrvletSessionStore((state) =>
    workspacePath === undefined
      ? undefined
      : selectWorkspaceOrvletState(state, workspacePath, workspaceIdentity).configOptions,
  );
  return useMemo(() => workflowSubagentProviderNameLookup(configOptions), [configOptions]);
}
