// Submodule initialization for new worktrees (row 3054, specs/worktrees.md "Worktree settings").
// Pure: the stored modes, the per-project override and the one resolution the Host uses.
import { z } from "zod";

/** How a new user task worktree initializes submodules. Off is `skip`. */
export const SUBMODULE_INIT_MODES = ["recursive", "top-level", "skip"] as const;
export type SubmoduleInitMode = (typeof SUBMODULE_INIT_MODES)[number];

export const SUBMODULE_INIT_MODE_LABEL: Record<SubmoduleInitMode, string> = {
  recursive: "Recursive",
  "top-level": "Top level only",
  skip: "Skip",
};

/** A project follows the global mode or chooses one for itself. */
export const submoduleInitProjectSchema = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("inherit") }),
  z.object({ mode: z.literal("recursive") }),
  z.object({ mode: z.literal("top-level") }),
  z.object({ mode: z.literal("skip") }),
]);
export type SubmoduleInitProjectSetting = z.infer<typeof submoduleInitProjectSchema>;

/** Stored under `gitWorkflow.submoduleInitForNewWorktrees`. */
export const submoduleInitSettingsSchema = z.object({
  mode: z.enum(SUBMODULE_INIT_MODES),
  /** Per project, keyed by the project's `workspaceIdentity?.trim() || workspacePath`. */
  projects: z.record(z.string(), submoduleInitProjectSchema).optional(),
});
export type SubmoduleInitSettings = z.infer<typeof submoduleInitSettingsSchema>;

/** Settings fields the one resolution reads (legacy boolean included). */
export interface SubmoduleInitSourceSettings {
  initSubmodulesForNewWorktrees?: boolean;
  submoduleInitForNewWorktrees?: SubmoduleInitSettings;
}

/**
 * The mode that applies to one project (row 3054). A valid per-project choice wins, then the global
 * mode; without the new setting object the legacy boolean keeps its meaning (`true` = recursive,
 * `false`/absent = skip). This is the only place the stored shapes are combined.
 */
export function resolveSubmoduleInitMode(
  settings: SubmoduleInitSourceSettings | undefined,
  projectKey?: string,
): SubmoduleInitMode {
  const parsed = submoduleInitSettingsSchema.safeParse(settings?.submoduleInitForNewWorktrees);
  if (parsed.success) {
    const project = projectKey ? parsed.data.projects?.[projectKey] : undefined;
    if (project && project.mode !== "inherit") return project.mode;
    return parsed.data.mode;
  }
  return settings?.initSubmodulesForNewWorktrees === true ? "recursive" : "skip";
}

/** The stored per-project choice for one project, or `inherit` when it has none. */
export function storedSubmoduleInitProjectMode(
  settings: SubmoduleInitSourceSettings | undefined,
  projectKey: string,
): SubmoduleInitProjectSetting["mode"] {
  const parsed = submoduleInitSettingsSchema.safeParse(settings?.submoduleInitForNewWorktrees);
  return parsed.success ? (parsed.data.projects?.[projectKey]?.mode ?? "inherit") : "inherit";
}
