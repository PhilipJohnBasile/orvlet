import type { OrvletPluginInfo, OrvletPluginUserConfigOption } from "@orvlet/shared";

export type PluginOptionDraftValue = string | number | boolean | null;

interface PluginConfigPatch {
  options: Record<string, string | number | boolean>;
  clearOptionKeys: string[];
}

/**
 * Build a Plugin Configuration write patch.
 *
 * `configuredOptions` is the effective value in the current scope and cannot be written back as a whole draft;
 * otherwise, when the Workspace page changes only one field, it would also pin the User/default values of other fields
 * to the Workspace override. Only fields explicitly produced by the draft belong to this write.
 */
export function buildPluginConfigPatch(
  plugin: Pick<OrvletPluginInfo, "userConfig">,
  drafts: Record<string, PluginOptionDraftValue | undefined>,
): PluginConfigPatch {
  const options: Record<string, string | number | boolean> = {};
  const clearOptionKeys: string[] = [];

  for (const [key, option] of Object.entries(plugin.userConfig ?? {}) as [
    string,
    OrvletPluginUserConfigOption,
  ][]) {
    const draft = drafts[key];
    if (draft === undefined) continue;
    if (draft === null) {
      clearOptionKeys.push(key);
      continue;
    }

    // For sensitive fields, an empty string still means "no value has been modified"; only null is an explicit clear.
    if (option.sensitive && draft === "") continue;

    if (option.type === "number") {
      const numeric = typeof draft === "number" ? draft : Number(draft);
      if (Number.isFinite(numeric)) options[key] = numeric;
      continue;
    }
    options[key] = draft;
  }

  return { options, clearOptionKeys };
}
