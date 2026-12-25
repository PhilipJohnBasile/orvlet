import { useId, useState } from "react";
import type { GitFileChange } from "@orvlet/shared";
import type { TaskFolderEntryView } from "@orvlet/shared/task-folder-view";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { requestOpenWorktreeTask } from "@/git-action-menu/worktreeTaskEvents.js";
import { useConfirmDialog } from "@/hooks/useConfirmDialog.js";
import { useTaskFolders, type TaskFoldersState } from "@/hooks/useTaskFolders.js";
import { useTaskFolderPullRequests, type TaskFolderPullRequests } from "@/hooks/useTaskFolderPullRequests.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { TaskFolderLaunchPicker } from "@/workspace/TaskFolderLaunchPicker.js";
import { GitPaneTaskFolderLayout } from "@/GitPane/GitPaneTaskFolderLayout.js";
import { TaskFolderRepoSections, type TaskFolderRepoStatus } from "@/workspace/TaskFolderRepoSections.js";

export interface GitPaneTaskFolderPanelProps {
  workspacePath: string;
  workspaceIdentity?: string | undefined;
  workspaceRemoteSessionId?: string | undefined;
  /** Opens a changed file of a member checkout (absolute path on the owning Host). */
  onOpenFile?: (absolutePath: string) => void;
}

/** A task ID from the branch name: allowed characters only, plus a time suffix so it is unique. */
export function taskFolderIdFromBranch(branch: string, now = Date.now()): string {
  const slug = branch.replace(/[^A-Za-z0-9._-]+/gu, "-").replace(/^[^A-Za-z0-9]+/u, "").replace(/-+$/u, "").slice(0, 96);
  return `${slug || "task-folder"}-${now.toString(36)}`;
}

function statusMap(entry: TaskFolderEntryView, pullRequests: TaskFolderPullRequests): Map<string, TaskFolderRepoStatus> {
  return new Map(entry.members.map((member) => {
    const prs = pullRequests.get(member.repositoryIdentity);
    return [
      member.repositoryIdentity,
      { checkout: member.checkout, ...(member.changes ? { changes: member.changes } : {}), ...(prs ? { pullRequests: prs } : {}) },
    ];
  }));
}

function TaskFolderCard({ entry, state, canOpen, onOpenFile, remoteSessionId }: {
  entry: TaskFolderEntryView;
  state: TaskFoldersState;
  canOpen: boolean;
  remoteSessionId?: string | null | undefined;
  onOpenFile?: ((absolutePath: string) => void) | undefined;
}) {
  const heading = useId();
  const requestConfirmation = useConfirmDialog();
  const platform = useOptionalPlatform();
  const { manifest } = entry;
  const pullRequests = useTaskFolderPullRequests(entry, { workspacePath: manifest.workspacePath, workspaceIdentity: manifest.workspaceIdentity, workspaceRemoteSessionId: remoteSessionId });
  const busy = state.pending !== null;
  const scope = {
    workspacePath: manifest.workspacePath,
    ...(manifest.workspaceIdentity ? { workspaceIdentity: manifest.workspaceIdentity } : {}),
    taskId: manifest.taskId,
  };
  const removal = state.lastRemoval?.taskId === manifest.taskId ? state.lastRemoval : null;
  const memberList = manifest.repositories.map((member) => `${member.name} (${member.worktreePath})`).join(", ");

  const remove = async () => {
    const confirmed = await requestConfirmation({
      title: "Remove task folder?",
      description: `Removes the clean checkouts of ${memberList}. A checkout with local changes, untracked or ignored files is kept. Branches are kept.`,
      confirmLabel: "Remove task folder",
      confirmVariant: "destructive",
    });
    if (!confirmed) return;
    await state.run("remove", (service) => service.removeTaskFolder({ ...scope, confirm: true, expectedRevision: manifest.updatedAt }));
  };
  const rewind = async () => {
    const confirmed = await requestConfirmation({
      title: "Rewind task folder?",
      description: "Resets each clean checkout to the commit it started from. A checkout with local changes is skipped and keeps them.",
      confirmLabel: "Rewind",
      confirmVariant: "destructive",
    });
    if (!confirmed) return;
    await state.run("rewind", (service) => service.rewindTaskFolder({ ...scope, expectedRevision: manifest.updatedAt }));
  };

  return (
    <section aria-labelledby={heading} className="space-y-2 border-t border-border pt-3" data-testid="task-folder-card" data-task-id={manifest.taskId}>
      <header className="space-y-1">
        <h3 id={heading} className="font-medium text-ui-base">{manifest.branch}</h3>
        <p className="break-all font-mono text-ui-sm text-foreground-subtle">{manifest.rootPath}</p>
        <div className="flex flex-wrap gap-2">
          {canOpen && (
            <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => requestOpenWorktreeTask({ worktreePath: manifest.projectPath })}>
              Open
            </Button>
          )}
          <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => void rewind()}>Rewind…</Button>
          <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => void remove()}>Remove…</Button>
        </div>
      </header>
      {removal && removal.kept.length > 0 && (
        <ul aria-label="Checkouts kept" className="space-y-1 text-ui-sm">
          {removal.kept.map((item) => (
            <li key={item.worktreePath} className="break-words"><span className="font-mono">{item.worktreePath}</span>: {item.reason}</li>
          ))}
        </ul>
      )}
      <TaskFolderRepoSections
        manifest={manifest}
        statusByRepository={statusMap(entry, pullRequests)}
        trackedRepositories={state.view?.choices ?? []}
        {...(state.rewindResult ? { rewindResult: state.rewindResult } : {})}
        busy={busy}
        onAttachRepository={(request) => void state.run("attach", (service) => service.attachTaskFolderRepository(request))}
        onRestoreMissing={(request) => void state.run("restore", (service) => service.restoreTaskFolder(request))}
        onOpenDiff={(_member, change: GitFileChange) => onOpenFile?.(change.path)}
        onOpenPullRequest={(_member, pr) => void platform?.openExternal(pr.url)}
      />
    </section>
  );
}

function shouldShow(state: TaskFoldersState): boolean {
  const view = state.view;
  if (state.unavailable || !view) return false;
  return view.taskFolders.length > 0 || view.choices.length + view.discovered.length >= 2 || view.exclusions.length > 0 || view.trackedRepositories.length > 0 || view.suggestions.length > 0 || view.layout !== undefined;
}

/**
 * The Git pane's Task folders section (specs/multi-folder-projects.md, "Desktop wiring"): Host-owned
 * discovery, tracking, launch, attach, restore, rewind and owner-confirmed removal of coordinated
 * multi-repository task folders. Hidden for an older Host and for single-repository projects.
 */
export function GitPaneTaskFolderPanel(props: GitPaneTaskFolderPanelProps) {
  const key = JSON.stringify([props.workspaceIdentity?.trim() || props.workspacePath, props.workspaceRemoteSessionId]);
  return <ProjectTaskFolders key={key} {...props} />;
}

function ProjectTaskFolders({ workspacePath, workspaceIdentity, workspaceRemoteSessionId, onOpenFile }: GitPaneTaskFolderPanelProps) {
  const state = useTaskFolders({ workspacePath, workspaceIdentity, workspaceRemoteSessionId });
  const [repositories, setRepositories] = useState<string[] | undefined>(undefined);
  const [branch, setBranch] = useState("");
  const branchId = useId();
  if (!shouldShow(state)) return null;
  const view = state.view!;
  const target = { workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}) };
  const busy = state.pending !== null;
  const defaultBranch = `task-folder/${view.taskFolders.length + 1}`;
  const chosenBranch = branch.trim() || defaultBranch;
  const canOpen = !workspaceIdentity?.trim() && !workspaceRemoteSessionId;

  const update = (action: "track" | "untrack" | "exclude" | "include", path: string) =>
    void state.run(action, (service) => service.updateTaskFolderProject({ ...target, action, path }));
  const launch = (selection: { trackedFolders?: string[] | undefined; repositories?: string[] | undefined }) =>
    void state.run("create", (service) => service.createTaskFolder({
      ...target,
      taskId: taskFolderIdFromBranch(chosenBranch),
      branch: chosenBranch,
      ...(selection.trackedFolders ? { trackedFolders: selection.trackedFolders } : {}),
      ...(selection.repositories ? { repositories: selection.repositories } : {}),
    }), () => {
      setBranch("");
      setRepositories(undefined);
    });

  return (
    <section aria-label="Task folders" className="space-y-4 border-b border-border p-3" data-testid="git-task-folders">
      <header className="space-y-1">
        <div className="flex items-center justify-between gap-2">
          <h2 className="font-medium text-ui-base">Task folders</h2>
          <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => void state.refresh()} data-testid="task-folders-refresh">Refresh</Button>
        </div>
        <p className="text-ui-sm text-foreground-subtle" data-testid="task-folder-discovery-stats">
          Scanned {view.discovery.visitedDirectories} {view.discovery.visitedDirectories === 1 ? "folder" : "folders"} for repositories
          {view.discovery.truncated ? " (the scan limit was reached)" : ""}.
        </p>
      </header>
      {view.trackedRepositories.length > 0 && (
        <ul aria-label="Tracked repositories" className="space-y-1">
          {view.trackedRepositories.map((repo) => (
            <li key={repo.path} className="flex flex-wrap items-center gap-2 text-ui-sm">
              <span className="break-all font-mono text-foreground-subtle">{repo.path}</span>
              <Button type="button" size="sm" variant="outline" disabled={busy} aria-label={`Stop tracking ${repo.path}`} onClick={() => update("untrack", repo.path)}>Stop tracking</Button>
            </li>
          ))}
        </ul>
      )}
      {view.exclusions.length > 0 && (
        <ul aria-label="Excluded from discovery" className="space-y-1">
          {view.exclusions.map((path) => (
            <li key={path} className="flex flex-wrap items-center gap-2 text-ui-sm">
              <span className="break-all text-foreground-subtle">{path}</span>
              <Button type="button" size="sm" variant="ghost" disabled={busy} aria-label={`Include ${path}`} onClick={() => update("include", path)}>Include</Button>
            </li>
          ))}
        </ul>
      )}
      {view.suggestionErrors.map((item) => (
        <p key={item.file} className="break-words text-ui-sm text-destructive">{item.message}</p>
      ))}
      <GitPaneTaskFolderLayout state={state} target={target} />
      <div className="space-y-1">
        <label htmlFor={branchId} className="text-ui-sm font-medium">Branch</label>
        <Input id={branchId} value={branch} placeholder={defaultBranch} disabled={busy} onChange={(event) => setBranch(event.target.value)} />
      </div>
      <TaskFolderLaunchPicker
        projectKey={view.projectKey}
        trackedRepositories={view.choices}
        repositories={repositories}
        discoveredRepositories={view.discovered}
        workspaceSuggestions={view.suggestions}
        busy={busy}
        {...(state.error ? { error: state.error } : {})}
        onRepositoriesChange={setRepositories}
        onAddRepository={(path) => update("track", path)}
        onExcludeRepository={(path) => update("exclude", path)}
        onLaunch={launch}
      />
      {view.taskFolders.map((entry: TaskFolderEntryView) => (
        <TaskFolderCard key={entry.manifest.taskId} entry={entry} state={state} canOpen={canOpen} onOpenFile={onOpenFile} remoteSessionId={workspaceRemoteSessionId} />
      ))}
    </section>
  );
}
