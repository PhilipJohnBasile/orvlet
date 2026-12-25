// Copyright 2026 The Orvlet contributors
// SPDX-License-Identifier: Apache-2.0
//
// The background-task tree of a session (ledger row 1778, specs/sdk-host-control.md).

export type TaskStatus = "running" | "waiting" | "blocked" | "completed" | "failed" | "cancelled" | "lost";

/** One live or finished background task: a subagent, a command, a workflow or a watcher. */
export interface TaskNode {
  taskId: string;
  /** The task that started this one; absent for tasks of the session's own agent. */
  parentTaskId?: string;
  /** 1 for tasks of the session's own agent, 2 for what its subagents started, and so on. */
  depth: number;
  kind: "subagent" | "bash" | "workflow" | "monitor";
  subagentType?: string;
  /** The turn that started the task. */
  runId?: string;
  background: boolean;
  /** Started by the runtime for upkeep (watchers), not by a person's request. */
  housekeeping: boolean;
  status: TaskStatus;
  title: string;
  childSessionId?: string;
  startedAt?: number;
  endedAt?: number;
}

export interface TaskSnapshot {
  sessionId: string;
  /** Grows with every change of the tree. */
  revision: number;
  tasks: TaskNode[];
}

export type TaskEvent =
  | { sessionId: string; event: "started"; task: TaskNode }
  | { sessionId: string; event: "progress"; task: TaskNode; summary: string }
  | { sessionId: string; event: "finished"; task: TaskNode };

export interface TaskTextChunk {
  sessionId: string;
  taskId: string;
  childSessionId: string;
  text: string;
}

export interface TaskEventOptions {
  /** One-line summaries of running subagents at this interval (1000 ms or more); omit for none. */
  progressIntervalMs?: number;
  /** Stream the text running subagents produce. */
  subagentText?: boolean;
  onSnapshot?: (snapshot: TaskSnapshot) => void;
  onEvent?: (event: TaskEvent) => void;
  onText?: (chunk: TaskTextChunk) => void;
}

/** Rebuilds the nested view from a snapshot: roots first, children under their parent task. */
export function taskForest(tasks: readonly TaskNode[]): Array<TaskNode & { children: Array<TaskNode & { children: unknown[] }> }> {
  const byParent = new Map<string | undefined, TaskNode[]>();
  for (const task of tasks) byParent.set(task.parentTaskId, [...(byParent.get(task.parentTaskId) ?? []), task]);
  const build = (parent: string | undefined): Array<TaskNode & { children: any[] }> =>
    (byParent.get(parent) ?? []).map((task) => ({ ...task, children: build(task.taskId) }));
  return build(undefined);
}

export function taskEventsMeta(options: TaskEventOptions | undefined): Record<string, unknown> {
  if (!options) return {};
  return {
    taskEvents: {
      ...(options.progressIntervalMs !== undefined ? { progressIntervalMs: options.progressIntervalMs } : {}),
      ...(options.subagentText ? { subagentText: true } : {}),
    },
  };
}
