// Multi-folder projects (specs/multi-folder-projects.md, "Git panel"): which of the project's
// folders the Git panel shows. One choice per project key, kept in this window's memory; a choice
// that is no longer one of the project's usable folders falls back to the main folder.
import { useMemo, useSyncExternalStore } from "react";
import { useProjectFolders } from "@/hooks/useProjectFolders.js";

const selectedByProject = new Map<string, string>();
const listeners = new Set<() => void>();
let revision = 0;

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function getRevision(): number {
  return revision;
}

export function selectGitRepositoryFolder(projectKey: string, folder: string): void {
  if (selectedByProject.get(projectKey) === folder) return;
  selectedByProject.set(projectKey, folder);
  revision += 1;
  for (const listener of listeners) listener();
}

/** The folders the Git panel can show: the main folder first, then the usable additional ones. */
export function resolveGitRepositoryFolderOptions(
  primaryFolder: string,
  folders: ReadonlyArray<{ path: string; problem?: string }>,
): string[] {
  const options = [primaryFolder];
  for (const folder of folders) {
    if (!folder.problem && !options.includes(folder.path)) options.push(folder.path);
  }
  return options;
}

export function resolveSelectedGitRepositoryFolder(
  selected: string | undefined,
  options: readonly string[],
): string {
  return selected && options.includes(selected) ? selected : options[0]!;
}

export function useGitRepositoryFolder(target: {
  workspacePath: string;
  workspaceIdentity?: string | null;
  workspacePurpose?: string;
}): { folder: string; options: string[]; projectKey: string } {
  const projectKey = target.workspaceIdentity?.trim() || target.workspacePath;
  const { view } = useProjectFolders(target);
  const currentRevision = useSyncExternalStore(subscribe, getRevision, getRevision);
  const options = useMemo(
    () => resolveGitRepositoryFolderOptions(target.workspacePath, view?.folders ?? []),
    [target.workspacePath, view],
  );
  const folder = useMemo(() => {
    void currentRevision;
    return resolveSelectedGitRepositoryFolder(selectedByProject.get(projectKey), options);
  }, [currentRevision, options, projectKey]);
  return { folder, options, projectKey };
}
