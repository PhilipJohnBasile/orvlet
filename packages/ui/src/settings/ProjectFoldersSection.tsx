// Settings → Project folders (specs/multi-folder-projects.md): the additional folders of the active
// project. They live on the host that runs the project's agent; a remote project's folders are
// paths on that remote host and are typed, not picked in the local Finder.
import { SettingsNoProjectNotice } from "@/settings/SettingsNoProjectNotice.js";
import { useState } from "react";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useProjectFolders } from "@/hooks/useProjectFolders.js";
import { SettingsSubsection } from "@/settings/SettingsFormRows.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";

export const TID_PROJECT_FOLDERS_SECTION = "settings-project-folders";

function isRemoteProject(workspacePath: string, workspaceIdentity: string | undefined): boolean {
  return Boolean(workspaceIdentity && workspaceIdentity !== workspacePath);
}

export function ProjectFoldersSection({
  workspacePath,
  workspaceIdentity,
  workspacePurpose,
  workspaceLabel,
}: {
  workspacePath?: string | null;
  workspaceIdentity?: string | null;
  workspacePurpose?: string;
  workspaceLabel?: string;
}) {
  const platform = useOptionalPlatform();
  const path = workspacePurpose === "conversation" ? undefined : workspacePath?.trim() || undefined;
  const identity = workspaceIdentity?.trim() || undefined;
  const state = useProjectFolders({ workspacePath: path, workspaceIdentity: identity, workspacePurpose });
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);

  const intro = (
    <p className="text-ui-base leading-6 text-foreground-subtle">
      Add folders that belong to the same project, such as a shared library or a documentation repository. The
      agent works in all of them: its file tools, search, the Git panel (one repository at a time) and the
      command sandbox treat them like the project's main folder. The project is still identified by its main
      folder. A path outside all of the project's folders stays outside.
    </p>
  );

  if (!path) {
    return (
      <div className="min-w-0 space-y-3" data-testid={TID_PROJECT_FOLDERS_SECTION}>
        {intro}
        <SettingsNoProjectNotice>Open a project to add folders to it.</SettingsNoProjectNotice>
      </div>
    );
  }
  if (state.unavailable) {
    return (
      <div className="min-w-0 space-y-3" data-testid={TID_PROJECT_FOLDERS_SECTION}>
        {intro}
        <p className="text-ui-base text-foreground-subtle">
          The computer that runs this project's agent does not support additional folders. Update Orvlet there first.
        </p>
      </div>
    );
  }

  const remote = isRemoteProject(path, identity);
  const folders = state.view?.folders ?? [];
  const current = folders.map((folder) => folder.path);

  const save = async (next: string[]) => {
    setBusy(true);
    try {
      return await state.save(next);
    } finally {
      setBusy(false);
    }
  };

  const addFolder = async (folder: string) => {
    const trimmed = folder.trim();
    if (!trimmed) return;
    if (await save([...current, trimmed])) setDraft("");
  };

  const pickFolder = async () => {
    const chosen = await platform?.selectDirectory();
    if (chosen) await addFolder(chosen);
  };

  return (
    <div className="min-w-0 space-y-4" data-testid={TID_PROJECT_FOLDERS_SECTION}>
      {intro}
      <SettingsSubsection
        title={workspaceLabel ? `Folders of ${workspaceLabel}` : "Folders of this project"}
        description={
          remote
            ? "This project runs on another computer. Its folders must be on that same computer; type their paths there."
            : "Folders on this Mac. Your home folder, folders that contain it and folders with credentials cannot be added."
        }
      >
        <SettingsRow label="Main folder" description={<span className="font-mono">{path}</span>} control={null} />
        {folders.map((folder) => (
          <SettingsRow
            key={folder.path}
            label={<span className="font-mono break-all">{folder.path}</span>}
            description={folder.problem ? `Not used: ${folder.problem}` : "Used by the agent."}
            control={
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={busy}
                aria-label={`Remove ${folder.path}`}
                data-testid="settings-project-folders-remove"
                onClick={() => void save(current.filter((entry) => entry !== folder.path))}
              >
                Remove
              </Button>
            }
          />
        ))}
        <SettingsRow
          label="Add a folder"
          description={
            remote ? "An absolute path on the project's computer." : "Choose a folder, or type an absolute path."
          }
          controlLayout="wide"
          detail={
            <Input
              size="lg"
              value={draft}
              aria-label="Folder path"
              placeholder={remote ? "/home/you/shared-lib" : "/Users/you/code/shared-lib"}
              data-testid="settings-project-folders-path"
              onChange={(event) => setDraft(event.currentTarget.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") void addFolder(draft);
              }}
              className="min-w-0 font-mono"
            />
          }
          control={
            <div className="flex gap-2">
              <Button
                type="button"
                size="sm"
                disabled={busy || !draft.trim()}
                data-testid="settings-project-folders-add"
                onClick={() => void addFolder(draft)}
              >
                Add
              </Button>
              {!remote && platform?.selectDirectory ? (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={busy}
                  data-testid="settings-project-folders-choose"
                  onClick={() => void pickFolder()}
                >
                  Choose…
                </Button>
              ) : null}
            </div>
          }
        />
      </SettingsSubsection>
      {state.error || state.view?.error ? (
        <p className="text-ui-base text-destructive" role="alert" data-testid="settings-project-folders-error">
          {state.error ?? state.view?.error}
        </p>
      ) : null}
      {state.view ? (
        <p className="text-ui-sm text-foreground-subtle">
          Saved in <span className="font-mono">{state.view.filePath}</span> on the computer that runs the agent.
          Project files cannot add folders.
        </p>
      ) : null}
    </div>
  );
}
