// Settings → Git → "Submodules in new worktrees" (row 3054, specs/worktrees.md "Worktree settings").
// The global Recursive / Top level only / Skip choice and the active project's inherit-or-explicit choice.
import {
  SUBMODULE_INIT_MODES,
  SUBMODULE_INIT_MODE_LABEL,
  resolveSubmoduleInitMode,
  storedSubmoduleInitProjectMode,
  type GitWorkflowSettings,
  type SubmoduleInitMode,
} from "@orvlet/shared";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";

const GLOBAL_DESCRIPTION =
  "After creating a task worktree, Recursive runs git submodule update --init --recursive, Top level only runs it without --recursive so a submodule's own submodules stay uninitialized, and Skip runs no submodule command. Uses the network for the URLs the repository declares; a failure does not stop creation.";

export function GitSubmoduleInitSettings({
  stored,
  saving,
  save,
  workspacePath,
  workspaceIdentity,
}: {
  stored: GitWorkflowSettings;
  saving: boolean;
  save: (patch: Partial<GitWorkflowSettings>, message: string) => Promise<void>;
  workspacePath?: string | null;
  workspaceIdentity?: string;
}) {
  const globalMode = resolveSubmoduleInitMode(stored);
  const projectKey = workspaceIdentity?.trim() || workspacePath || "";
  const projectMode = projectKey ? storedSubmoduleInitProjectMode(stored, projectKey) : null;
  const current = stored.submoduleInitForNewWorktrees ?? { mode: globalMode };
  const projects = current.projects ?? {};

  const saveGlobal = (mode: SubmoduleInitMode) =>
    save(
      {
        submoduleInitForNewWorktrees: { ...current, mode },
        // The new object now carries the choice; the legacy boolean no longer decides.
        initSubmodulesForNewWorktrees: undefined,
      },
      mode === "skip"
        ? "New worktrees will skip submodules."
        : mode === "recursive"
          ? "New worktrees will initialize submodules recursively."
          : "New worktrees will initialize top-level submodules only.",
    );

  const saveProject = (mode: "inherit" | SubmoduleInitMode) => {
    const next = { ...projects };
    if (mode === "inherit") delete next[projectKey];
    else next[projectKey] = { mode };
    return save(
      {
        submoduleInitForNewWorktrees: { ...current, mode: globalMode, projects: next },
        initSubmodulesForNewWorktrees: undefined,
      },
      mode === "inherit" ? "This project now follows the global submodule setting." : "Saved the submodule setting for this project.",
    );
  };

  return (
    <>
      <SettingsRow
        label="Submodules in new worktrees"
        description={GLOBAL_DESCRIPTION}
        control={
          <Select value={globalMode} disabled={saving} onValueChange={(mode) => void saveGlobal(mode as SubmoduleInitMode)}>
            <SelectTrigger size="lg" className="w-56 justify-between" aria-label="Submodules in new worktrees" data-testid="settings-git-submodule-init-mode">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {SUBMODULE_INIT_MODES.map((mode) => (
                <SelectItem key={mode} value={mode}>
                  {SUBMODULE_INIT_MODE_LABEL[mode]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        }
      />
      {projectMode ? (
        <SettingsRow
          label="Submodules in this project"
          description="Inherit follows the global mode above. A project choice applies only to worktrees created for this project."
          control={
            <Select value={projectMode} disabled={saving} onValueChange={(mode) => void saveProject(mode as "inherit" | SubmoduleInitMode)}>
              <SelectTrigger size="lg" className="w-56 justify-between" aria-label="Submodules in this project" data-testid="settings-git-submodule-init-project">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="inherit">Inherit</SelectItem>
                {SUBMODULE_INIT_MODES.map((mode) => (
                  <SelectItem key={mode} value={mode}>
                    {SUBMODULE_INIT_MODE_LABEL[mode]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          }
        />
      ) : null}
    </>
  );
}
