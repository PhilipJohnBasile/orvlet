/** Pure rules for the composer "Tool settings" section (specs/ui-in-context-settings.md, P4-3). */
import type { SettingsSectionId } from "@/lib/settingsNavigation.js";

export type ComposerToolId = "webSearch" | "computerUse" | "browser" | "memory";

export interface ComposerToolSettingsInput {
  webSearch?: { useProviderSearch?: boolean; backend?: string } | undefined;
  computerUseEnabled?: boolean | undefined;
  browserMemoryEnabled?: boolean | undefined;
  memoryEnabled?: boolean | undefined;
}

export interface ComposerToolRow {
  id: ComposerToolId;
  label: string;
  description: string;
  checked: boolean;
  section: SettingsSectionId;
}

/** Same defaults as the Settings pages: provider search is on unless explicitly false. */
export function buildComposerToolRows(input: ComposerToolSettingsInput, options: { remote: boolean }): ComposerToolRow[] {
  const rows: ComposerToolRow[] = [
    {
      id: "webSearch",
      label: "Web search",
      description: "Use the model's built-in search when it has one.",
      checked: input.webSearch?.useProviderSearch !== false,
      section: "webSearch",
    },
    {
      id: "computerUse",
      label: "Computer Use",
      description: "Let the agent operate apps on this computer. It asks before using each app.",
      checked: input.computerUseEnabled === true,
      section: "computerUse",
    },
    {
      id: "browser",
      label: "Browser memory",
      description: "Remember pages the built-in browser visited for the agent.",
      checked: input.browserMemoryEnabled === true,
      section: "browser",
    },
    {
      id: "memory",
      label: "Memory",
      description: "Let the agent keep notes across tasks.",
      checked: input.memoryEnabled === true,
      section: "memory",
    },
  ];
  return options.remote ? rows.filter((row) => row.id !== "computerUse") : rows;
}

/** The settings patch for one toggle; Web search merges into the stored object so other keys stay. */
export function composerToolPatch(
  id: ComposerToolId,
  next: boolean,
  stored: ComposerToolSettingsInput,
): Record<string, unknown> {
  switch (id) {
    case "webSearch":
      return { webSearch: { ...stored.webSearch, useProviderSearch: next } };
    case "computerUse":
      return { computerUseEnabled: next };
    case "browser":
      return { browserMemoryEnabled: next };
    case "memory":
      return { memoryEnabled: next };
  }
}
