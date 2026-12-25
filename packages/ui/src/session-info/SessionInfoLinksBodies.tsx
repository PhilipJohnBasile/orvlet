// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row 3196: the Pull requests and Relationships rows of the Session info card.
import type { OrvletTaskMeta } from "@orvlet/shared";
import type { PullRequestLink } from "@orvlet/shared/pull-request-reference";

export function SessionInfoPullRequestsBody({
  links,
  onOpenUrl,
}: {
  links: readonly PullRequestLink[];
  onOpenUrl: (url: string) => void;
}) {
  if (links.length === 0) {
    return <p className="text-ui-sm text-foreground-subtle" data-testid="session-info-pull-requests-empty">No pull request is linked to this task.</p>;
  }
  return (
    <ul className="flex flex-col gap-1" data-testid="session-info-pull-requests">
      {links.map((link) => (
        <li key={link.url} className="flex min-w-0 items-center gap-2 text-ui-sm">
          <button
            type="button"
            className="min-w-0 truncate text-left text-foreground underline-offset-2 hover:underline"
            data-testid="session-info-pull-request"
            onClick={() => onOpenUrl(link.url)}
          >
            {link.owner}/{link.repo}#{link.number}
          </button>
        </li>
      ))}
    </ul>
  );
}

export interface TaskRelationships {
  parent: OrvletTaskMeta | null;
  forkedFrom: OrvletTaskMeta | null;
  children: OrvletTaskMeta[];
}

/** The tasks around one task: where it was started from, forked from, and what it started. Pure. */
export function resolveTaskRelationships(task: OrvletTaskMeta | undefined, siblings: readonly OrvletTaskMeta[]): TaskRelationships {
  if (!task) return { parent: null, forkedFrom: null, children: [] };
  const byId = new Map(siblings.map((entry) => [entry.taskId, entry]));
  return {
    parent: task.parentTaskId ? (byId.get(task.parentTaskId) ?? null) : null,
    forkedFrom: task.forkedFromTaskId ? (byId.get(task.forkedFromTaskId) ?? null) : null,
    children: siblings.filter((entry) => entry.parentTaskId === task.taskId),
  };
}

export function SessionInfoRelationshipsBody({
  relationships,
  onOpenTask,
}: {
  relationships: TaskRelationships;
  onOpenTask: (taskId: string) => void;
}) {
  const rows: Array<{ label: string; task: OrvletTaskMeta }> = [
    ...(relationships.parent ? [{ label: "Started by", task: relationships.parent }] : []),
    ...(relationships.forkedFrom ? [{ label: "Forked from", task: relationships.forkedFrom }] : []),
    ...relationships.children.map((task) => ({ label: "Started", task })),
  ];
  if (rows.length === 0) {
    return <p className="text-ui-sm text-foreground-subtle" data-testid="session-info-relationships-empty">This task is not related to another task.</p>;
  }
  return (
    <ul className="flex flex-col gap-1" data-testid="session-info-relationships">
      {rows.map(({ label, task }) => (
        <li key={`${label}:${task.taskId}`} className="flex min-w-0 items-center gap-2 text-ui-sm">
          <span className="w-20 shrink-0 text-foreground-subtle">{label}</span>
          <button type="button" className="min-w-0 truncate text-left hover:underline" data-testid="session-info-relationship" onClick={() => onOpenTask(task.taskId)}>
            {task.title || task.taskId}
          </button>
        </li>
      ))}
    </ul>
  );
}
