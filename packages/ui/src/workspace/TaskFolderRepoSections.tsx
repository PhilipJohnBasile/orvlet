import { useId } from "react";
import { linkedPullRequestKey, type GitFileChange, type LinkedPullRequest } from "@orvlet/shared";
import type {
  AttachRepositoryToTaskFolderRequest,
  RestoreMissingTaskFolderWorktreesRequest,
  TaskFolderManifest,
  TaskFolderRepoMember,
  TaskFolderRewindResult,
  TaskFolderRewoundRepo,
  TaskFolderSkippedRepo,
  TrackedRepository,
} from "@orvlet/shared/task-folders";
import { Button } from "@/components/ui/button.js";

export interface TaskFolderRepoStatus {
  checkout: "available" | "missing" | "unknown";
  changes?: readonly GitFileChange[];
  pullRequests?: readonly LinkedPullRequest[];
}

export interface TaskFolderRepoSectionsProps {
  manifest: TaskFolderManifest;
  /** Status from the current task folder, keyed by the member's repository identity. */
  statusByRepository: ReadonlyMap<string, TaskFolderRepoStatus>;
  trackedRepositories: readonly TrackedRepository[];
  rewindResult?: TaskFolderRewindResult;
  busy?: boolean;
  error?: string;
  onAttachRepository: (request: AttachRepositoryToTaskFolderRequest) => void;
  onRestoreMissing: (request: RestoreMissingTaskFolderWorktreesRequest) => void;
  onOpenDiff: (member: TaskFolderRepoMember, change: GitFileChange) => void;
  onOpenPullRequest: (member: TaskFolderRepoMember, pullRequest: LinkedPullRequest) => void;
}

function RepositorySection({
  member, status, rewound, skipped, onOpenDiff, onOpenPullRequest,
}: {
  member: TaskFolderRepoMember;
  status: TaskFolderRepoStatus | undefined;
  rewound: TaskFolderRewoundRepo | undefined;
  skipped: TaskFolderSkippedRepo | undefined;
  onOpenDiff: TaskFolderRepoSectionsProps["onOpenDiff"];
  onOpenPullRequest: TaskFolderRepoSectionsProps["onOpenPullRequest"];
}) {
  const heading = useId();
  const changes = status?.checkout === "available" ? status.changes : undefined;
  const pullRequests = status?.pullRequests;
  return (
    <section aria-labelledby={heading} className="space-y-2 rounded-md border border-border p-3">
      <header>
        <h3 id={heading} className="font-medium text-ui-base">{member.name}</h3>
        <p className="break-all font-mono text-ui-sm text-foreground-subtle">{member.worktreePath}</p>
        <p className="break-all text-ui-sm text-foreground-subtle">Branch {member.branch}</p>
        {status?.checkout === "missing" && <p className="text-ui-sm">Checkout is missing.</p>}
      </header>
      <div className="space-y-1">
        <h4 className="font-medium text-ui-sm">Diff</h4>
        {changes?.length ? (
          <ul>
            {changes.map((change) => (
              <li key={JSON.stringify([change.section, change.path])} className="flex flex-wrap items-center gap-x-2">
                <Button
                  type="button"
                  variant="link"
                  size="sm"
                  className="h-auto shrink whitespace-normal break-all px-0 text-left"
                  onClick={() => onOpenDiff(member, change)}
                >{change.repoRelativePath}</Button>
                <span className="text-ui-xs text-diff-added">+{change.added}</span>
                <span className="text-ui-xs text-diff-removed">−{change.removed}</span>
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-ui-sm text-foreground-subtle">{changes ? "No changes." : "Diff unavailable."}</p>
        )}
      </div>
      <div className="space-y-1">
        <h4 className="font-medium text-ui-sm">Pull requests</h4>
        {pullRequests?.length ? (
          <ul>
            {pullRequests.map((pr) => (
              <li key={linkedPullRequestKey(pr)} className="flex flex-wrap items-center gap-x-2">
                <Button
                  type="button"
                  variant="link"
                  size="sm"
                  className="h-auto shrink whitespace-normal break-all px-0 text-left"
                  onClick={() => onOpenPullRequest(member, pr)}
                >#{pr.number} {pr.title}</Button>
                <span className="text-ui-xs text-foreground-subtle">{pr.endedAs ?? pr.state}</span>
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-ui-sm text-foreground-subtle">
            {pullRequests ? "No pull requests." : "Pull request status unavailable."}
          </p>
        )}
      </div>
      {rewound && (
        <p className="break-all text-ui-sm">Rewound to <code className="font-mono">{rewound.targetCommit}</code>.</p>
      )}
      {skipped && (
        <div className="text-ui-sm">
          <p className="font-medium">
            {skipped.reasonCode === "dirty_worktree" ? "Rewind skipped · Local changes kept" : "Rewind skipped"}
          </p>
          <p className="break-words text-foreground-subtle">{skipped.reason}</p>
        </div>
      )}
    </section>
  );
}

export function TaskFolderRepoSections({
  manifest, statusByRepository, trackedRepositories, rewindResult, busy = false, error,
  onAttachRepository, onRestoreMissing, onOpenDiff, onOpenPullRequest,
}: TaskFolderRepoSectionsProps) {
  const scope = {
    taskId: manifest.taskId,
    workspacePath: manifest.workspacePath,
    ...(manifest.workspaceIdentity ? { workspaceIdentity: manifest.workspaceIdentity } : {}),
  };
  const attachedPaths = new Set(manifest.repositories.map(({ repositoryPath }) => repositoryPath));
  const canAttach = trackedRepositories.filter(({ path }) => !attachedPaths.has(path));
  const hasMissing = manifest.repositories.some(
    ({ repositoryIdentity }) => statusByRepository.get(repositoryIdentity)?.checkout === "missing",
  );
  const rewind = rewindResult?.projectKey === manifest.projectKey && rewindResult.taskId === manifest.taskId
    ? rewindResult
    : undefined;
  const rewound = new Map(rewind?.rewound.map((result) => [result.worktreePath, result]));
  const skipped = new Map(rewind?.skipped.map((result) => [result.worktreePath, result]));
  return (
    <section aria-label="Task folder repositories" aria-busy={busy} className="space-y-3">
      {error && <p role="alert" className="text-ui-sm text-destructive">{error}</p>}
      {hasMissing && (
        <Button type="button" variant="outline" disabled={busy} onClick={() => onRestoreMissing(scope)}>
          Restore missing checkouts
        </Button>
      )}
      <div className="space-y-2" aria-live="polite">
        {manifest.repositories.map((member) => (
          <RepositorySection
            key={member.repositoryIdentity}
            member={member}
            status={statusByRepository.get(member.repositoryIdentity)}
            rewound={rewound.get(member.worktreePath)}
            skipped={skipped.get(member.worktreePath)}
            onOpenDiff={onOpenDiff}
            onOpenPullRequest={onOpenPullRequest}
          />
        ))}
      </div>
      {canAttach.length > 0 && (
        <ul aria-label="Repositories available to attach" className="space-y-1">
          {canAttach.map(({ name, path }) => (
            <li key={path} className="flex flex-wrap items-center gap-2 text-ui-sm">
              <span>{name}</span> <span className="break-all text-foreground-subtle">{path}</span>
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={busy}
                aria-label={`Attach repository ${path}`}
                onClick={() => onAttachRepository({ ...scope, repositoryPath: path })}
              >Attach repository</Button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
