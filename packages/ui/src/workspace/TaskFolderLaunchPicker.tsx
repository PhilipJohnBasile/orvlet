import { useId, useState } from "react";
import type {
  CodeWorkspaceSuggestion,
  DiscoveredRepository,
  TaskFolderLaunchRequest,
  TrackedRepository,
} from "@orvlet/shared/task-folders";
import { Button } from "@/components/ui/button.js";
import { Checkbox } from "@/components/ui/checkbox.js";

export interface TaskFolderLaunchPickerProps {
  projectKey: string;
  trackedRepositories: readonly TrackedRepository[];
  repositories?: readonly string[] | undefined;
  discoveredRepositories?: readonly DiscoveredRepository[];
  workspaceSuggestions?: readonly CodeWorkspaceSuggestion[];
  busy?: boolean;
  error?: string;
  onRepositoriesChange: (repositories: string[] | undefined) => void;
  onAddRepository: (repositoryPath: string) => void;
  /** Optional: offers **Exclude** for a discovered repository (a stored discovery exclusion). */
  onExcludeRepository?: (repositoryPath: string) => void;
  onLaunch: (selection: Pick<TaskFolderLaunchRequest, "trackedFolders" | "repositories">) => void;
}

function suggestionIssue(suggestion: CodeWorkspaceSuggestion): string | undefined {
  if (!suggestion.exists) return "Folder is missing";
  if (!suggestion.isDirectory) return "Path is not a folder";
  if (!suggestion.isGitRepository) return "Folder is not a Git repository";
  if (suggestion.isLinkedWorktree) return "Folder is a linked worktree";
  if (!suggestion.realPath) return "Folder could not be resolved";
  return undefined;
}

function WorkspaceImportBanner({
  source, suggestions, trackedPaths, busy, onAdd,
}: {
  source: string;
  suggestions: ReadonlyMap<string, CodeWorkspaceSuggestion>;
  trackedPaths: ReadonlySet<string>;
  busy: boolean;
  onAdd: (path: string) => void;
}) {
  const [dismissed, setDismissed] = useState(false);
  const heading = useId();
  if (dismissed) return null;
  return (
    <section aria-labelledby={heading} className="space-y-2 rounded-md border border-border p-3">
      <h3 id={heading} className="font-medium text-ui-base">Import repositories from .code-workspace</h3>
      <p className="break-all text-ui-sm text-foreground-subtle">{source}</p>
      <ul className="space-y-1">
        {Array.from(suggestions, ([path, suggestion]) => {
          const issue = suggestionIssue(suggestion);
          const status = issue ?? (trackedPaths.has(path) ? "Already tracked" : undefined);
          return (
            <li key={path} className="flex flex-wrap items-center gap-2 text-ui-sm">
              <span>{suggestion.name}</span>
              <span className="break-all text-foreground-subtle">{suggestion.resolvedPath}</span>
              {status ? <span className="text-foreground-subtle">{status}</span> : (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={busy}
                  aria-label={`Add ${suggestion.name} from ${source}`}
                  onClick={() => onAdd(path)}
                >Add</Button>
              )}
            </li>
          );
        })}
      </ul>
      <Button type="button" size="sm" variant="ghost" onClick={() => setDismissed(true)}>Dismiss</Button>
    </section>
  );
}

export function TaskFolderLaunchPicker({
  projectKey,
  trackedRepositories,
  repositories,
  discoveredRepositories = [],
  workspaceSuggestions = [],
  busy = false,
  error,
  onRepositoriesChange,
  onAddRepository,
  onExcludeRepository,
  onLaunch,
}: TaskFolderLaunchPickerProps) {
  const id = useId();
  const trackedPaths = new Set(trackedRepositories.map(({ path }) => path));
  const selectedPaths = repositories === undefined
    ? trackedPaths
    : new Set(repositories.filter((path) => trackedPaths.has(path)));
  const groups = new Map<string, Map<string, CodeWorkspaceSuggestion>>();
  for (const suggestion of workspaceSuggestions) {
    const source = suggestion.sourceWorkspaceFile;
    const group = groups.get(source) ?? new Map<string, CodeWorkspaceSuggestion>();
    group.set(suggestion.realPath ?? suggestion.resolvedPath, suggestion);
    groups.set(source, group);
  }
  const discovered = discoveredRepositories.filter(({ realPath }) => !trackedPaths.has(realPath));
  const allSelected = selectedPaths.size === trackedPaths.size;
  const toggle = (path: string, checked: boolean) => {
    const next = new Set(selectedPaths);
    if (checked) next.add(path);
    else next.delete(path);
    onRepositoriesChange(next.size === trackedPaths.size ? undefined : [...next]);
  };
  return (
    <section aria-label="Task folder launch" className="space-y-3">
      <fieldset disabled={busy} className="space-y-2">
        <legend className="font-medium text-ui-base">Repositories for this task</legend>
        {trackedRepositories.length === 0 ? (
          <p className="text-ui-sm text-foreground-subtle">Add a repository to launch a task folder.</p>
        ) : (
          <>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={busy || allSelected}
              onClick={() => onRepositoriesChange(undefined)}
            >Select all repositories</Button>
            <ul className="space-y-1">
              {trackedRepositories.map(({ path, name }, index) => {
                const inputId = `${id}-${index}`;
                return (
                  <li key={path} className="flex items-center gap-2">
                    <Checkbox
                      id={inputId}
                      checked={selectedPaths.has(path)}
                      disabled={busy}
                      onCheckedChange={(checked) => toggle(path, checked === true)}
                    />
                    <label htmlFor={inputId} className="min-w-0 break-all text-ui-sm">
                      {name} <span className="text-foreground-subtle">{path}</span>
                    </label>
                  </li>
                );
              })}
            </ul>
          </>
        )}
      </fieldset>
      {discovered.length > 0 && (
        <section aria-label="Discovered repositories" className="space-y-1">
          <h3 className="font-medium text-ui-base">Discovered repositories</h3>
          <ul className="space-y-1">
            {discovered.map(({ name, realPath, relation }) => (
              <li key={realPath} className="flex flex-wrap items-center gap-2 text-ui-sm">
                <span>{name} <span className="text-foreground-subtle">({relation})</span></span>
                <span className="break-all text-foreground-subtle">{realPath}</span>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={busy}
                  aria-label={`Add repository ${realPath}`}
                  onClick={() => onAddRepository(realPath)}
                >Add</Button>
                {onExcludeRepository && (
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    disabled={busy}
                    aria-label={`Exclude repository ${realPath}`}
                    onClick={() => onExcludeRepository(realPath)}
                  >Exclude</Button>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}
      {Array.from(groups, ([source, suggestions]) => (
        <WorkspaceImportBanner
          key={JSON.stringify([projectKey, source])}
          source={source}
          suggestions={suggestions}
          trackedPaths={trackedPaths}
          busy={busy}
          onAdd={onAddRepository}
        />
      ))}
      {error && <p role="alert" className="text-ui-sm text-destructive">{error}</p>}
      <Button
        type="button"
        disabled={busy || selectedPaths.size === 0}
        onClick={() => onLaunch({
          trackedFolders: [...trackedPaths],
          ...(allSelected ? {} : { repositories: [...selectedPaths] }),
        })}
      >Launch task folder</Button>
    </section>
  );
}
