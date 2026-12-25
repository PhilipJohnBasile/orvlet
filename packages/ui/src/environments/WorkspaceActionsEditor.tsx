// Settings → Environments → "Actions for this workspace" (specs/project-environments.md, "Repository actions and
// workspace overrides"): the repository file's actions with this workspace's own list on top. A workspace entry
// replaces an action of the same name, hides it, or adds one; the repository file is never edited from here.
import { useEffect, useState } from "react";
import { WORKSPACE_ACTION_ENTRIES_MAX, type ProjectEnvironmentAction, type WorkspaceActionEntry } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Textarea } from "@/components/ui/textarea.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";
import { SettingsSubsection, SwitchRow } from "@/settings/SettingsFormRows.js";
import { SettingSourceBadge } from "@/environments/SettingSourceBadge.js";
import type { ProjectEnvironmentController } from "@/environments/useProjectEnvironment.js";

type Draft = { name: string; command: string; runOnSettle: boolean; stopOnSettle: boolean; nameLocked: boolean };

export function WorkspaceActionsEditor({
  controller,
  actions,
}: {
  controller: ProjectEnvironmentController;
  actions: readonly ProjectEnvironmentAction[];
}) {
  const { service, ref, perform, refresh } = controller;
  const [entries, setEntries] = useState<WorkspaceActionEntry[]>([]);
  const [draft, setDraft] = useState<Draft | null>(null);
  const refKey = ref ? `${ref.workspacePath}|${ref.workspaceIdentity ?? ""}` : "";

  useEffect(() => {
    if (!service || !ref) return undefined;
    let disposed = false;
    void service.getWorkspaceActions(ref).then((next) => {
      if (!disposed) setEntries(next);
    }, () => undefined);
    return () => {
      disposed = true;
    };
    // `ref` is derived from the workspace key.
  }, [refKey, service, actions]);

  const save = async (next: WorkspaceActionEntry[]) => {
    const saved = await perform("Save workspace actions", async (active) => {
      await active.setWorkspaceActions({ ...ref!, actions: next });
      return true;
    });
    if (saved) {
      setEntries(next);
      setDraft(null);
      await refresh();
    }
  };
  const nameOf = (entry: WorkspaceActionEntry) => entry.name.trim().toLowerCase();
  const without = (name: string) => entries.filter((entry) => nameOf(entry) !== name.trim().toLowerCase());
  const edit = (action: ProjectEnvironmentAction) =>
    setDraft({ name: action.name, command: action.command, runOnSettle: action.runOnSettle === true, stopOnSettle: action.stopOnSettle === true, nameLocked: true });

  const submit = () => {
    if (!draft) return;
    const entry: WorkspaceActionEntry = { name: draft.name.trim(), command: draft.command, ...(draft.runOnSettle ? { runOnSettle: true } : {}), stopOnSettle: draft.stopOnSettle };
    void save([...without(entry.name), entry]);
  };

  return (
    <SettingsSubsection
      title="Actions for this workspace"
      description="Your own list for this workspace, kept on this Mac and not in the repository. An action here replaces a repository action with the same name, can hide one, or adds a new one. Actions marked Run on settle start when the workspace is settled."
    >
      {entries.length > 0 ? (
        <div className="flex items-center justify-between gap-3 px-4 py-3">
          <SettingSourceBadge source="project" />
          <Button size="sm" variant="outline" data-testid="workspace-actions-reset-all" onClick={() => void save([])}>
            Reset all
          </Button>
        </div>
      ) : (
        <div className="px-4 py-3">
          <SettingSourceBadge source="repository" />
        </div>
      )}
      {actions.map((action) => (
        <SettingsRow
          key={action.id}
          label={`${action.name}${action.runOnSettle ? " · runs on settle" : ""}`}
          description={
            <>
              <span className="font-mono text-ui-sm">{action.command}</span>
              <span className="mt-1 block text-ui-sm text-foreground-subtle">{action.source === "workspace" ? "From this workspace" : "From the repository"}</span>
            </>
          }
          control={
            <div className="flex gap-2">
              <Button size="sm" variant="outline" data-testid={`workspace-action-edit-${action.id}`} onClick={() => edit(action)}>
                {action.source === "workspace" ? "Edit" : "Override"}
              </Button>
              <Button
                size="sm"
                variant="outline"
                data-testid={`workspace-action-remove-${action.id}`}
                onClick={() => void save(action.source === "workspace" ? without(action.name) : [...without(action.name), { name: action.name, hidden: true }])}
              >
                {action.source !== "workspace" ? "Hide here" : action.overrides ? "Use repository's" : "Remove"}
              </Button>
            </div>
          }
        />
      ))}
      {entries.filter((entry) => entry.hidden).map((entry) => (
        <SettingsRow
          key={`hidden-${entry.name}`}
          label={`${entry.name} (hidden here)`}
          description="A repository action this workspace does not show."
          control={
            <Button size="sm" variant="outline" onClick={() => void save(without(entry.name))}>
              Show again
            </Button>
          }
        />
      ))}
      {draft ? (
        <div className="space-y-3 px-4 py-3" data-testid="workspace-action-form">
          <Input aria-label="Action name" value={draft.name} disabled={draft.nameLocked} maxLength={80} onChange={(event) => setDraft({ ...draft, name: event.target.value })} />
          <Textarea aria-label="Action command" value={draft.command} placeholder="pnpm test" onChange={(event) => setDraft({ ...draft, command: event.target.value })} />
          <SwitchRow
            label="Run on settle"
            description="Starts this action when the workspace is settled (a pull request merged or closed, no activity for a while, or Settle). The environment must be enabled."
            checked={draft.runOnSettle}
            testId="workspace-action-run-on-settle"
            onChange={(checked) => setDraft({ ...draft, runOnSettle: checked })}
          />
          <SwitchRow
            label="Stop on task settlement"
            description="Stops this action and its descendants when its owning runtime task finishes. Output is retained. Undo does not restart it."
            checked={draft.stopOnSettle}
            testId="workspace-action-stop-on-settle"
            onChange={(checked) => setDraft({ ...draft, stopOnSettle: checked })}
          />
          <div className="flex gap-2">
            <Button size="sm" data-testid="workspace-action-save" disabled={!draft.name.trim() || !draft.command.trim()} onClick={submit}>
              Save
            </Button>
            <Button size="sm" variant="outline" onClick={() => setDraft(null)}>
              Cancel
            </Button>
          </div>
        </div>
      ) : (
        <div className="px-4 py-3">
          <Button
            size="sm"
            variant="outline"
            data-testid="workspace-action-add"
            disabled={entries.length >= WORKSPACE_ACTION_ENTRIES_MAX}
            onClick={() => setDraft({ name: "", command: "", runOnSettle: false, stopOnSettle: false, nameLocked: false })}
          >
            Add action
          </Button>
        </div>
      )}
    </SettingsSubsection>
  );
}
