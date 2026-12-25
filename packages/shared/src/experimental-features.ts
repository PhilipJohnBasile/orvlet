/**
 * The Settings → Experimental list (specs/experimental-features.md). Each entry is an existing
 * settings key that already gates a real code path; the Experimental page is a second view of that
 * one key, never a second store. Add an entry only together with the code that reads its key.
 */
export interface ExperimentalFeature {
  readonly id: string;
  /** The `AppSettings` key that stores the choice (a boolean; `undefined` means the default). */
  readonly settingKey: "dynamicWorkflowsEnabled" | "nativeSearchEnhancementsEnabled" | "experimentalWorkspaceTools";
  readonly label: string;
  readonly description: string;
  readonly stage: "Beta" | "Experimental";
  readonly defaultEnabled: boolean;
  /** Where the same switch also lives, for the "Also in" note. */
  readonly alsoIn?: string;
}

export const EXPERIMENTAL_FEATURES: readonly ExperimentalFeature[] = [
  {
    id: "dynamic-workflows",
    settingKey: "dynamicWorkflowsEnabled",
    label: "Dynamic workflows",
    description:
      "The agent can write a script that coordinates several subagents (/workflow). Each workflow asks for your confirmation before it runs. Off hides /workflow, the workflow tools and the workflow skill.",
    stage: "Beta",
    defaultEnabled: true,
    alsoIn: "Settings → Subagents → Workflows",
  },
  {
    id: "workspace-tools",
    settingKey: "experimentalWorkspaceTools",
    label: "Additional workspace tools",
    description: "Show Agent office, Career workspaces, Rooms, Work chat, Taste profile, Whiteboard and Lessons. Hiding these tools preserves your saved work.",
    stage: "Experimental",
    defaultEnabled: false,
  },
  {
    id: "native-search",
    settingKey: "nativeSearchEnhancementsEnabled",
    label: "Fast file search (ripgrep)",
    description:
      "The agent finds files and searches their contents with the bundled ripgrep tools. Off uses the built-in search. Applies to new sessions and to sessions restored after a restart.",
    stage: "Experimental",
    defaultEnabled: true,
    alsoIn: "Settings → Terminal → Search",
  },
];

/** The effective value of an experimental feature for stored settings (undefined means the default). */
export function isExperimentalFeatureEnabled(
  feature: ExperimentalFeature,
  settings: Partial<Record<ExperimentalFeature["settingKey"], boolean | undefined>> | null | undefined,
): boolean {
  const stored = settings?.[feature.settingKey];
  return typeof stored === "boolean" ? stored : feature.defaultEnabled;
}
