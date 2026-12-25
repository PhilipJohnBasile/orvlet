// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import type { Json, State, WorkflowCommand } from "@orvlet/shared/server-workflows";

export type WorkflowRun = State["runs"][number];

export interface WorkflowRunDetail {
  workspaceKey: string;
  runId: string;
  steps: readonly {
    id: string;
    title: string;
    status: WorkflowRun["status"];
    wakeAt?: number;
  }[];
  transcript: readonly { id: string; subagent: string; text: string }[];
  pullRequests: readonly { url: string; title: string; status?: string }[];
}

export interface WorkflowWorkbenchSnapshot {
  workspaceKey: string;
  definitions: readonly State["definitions"][number][];
  runs: readonly WorkflowRun[];
  hooks: readonly State["hooks"][number][];
  signals: readonly State["signals"][number][];
  kv: readonly State["kv"][number][];
}

export interface WorkflowSignalInput {
  workspaceKey: string;
  channel: string;
  signalKey: string;
  payload: Json;
}

export interface WorkflowAnswerInput {
  workspaceKey: string;
  runId: string;
  questionId: string;
  answer: Json;
}

export interface ServerWorkflowWorkbenchProps {
  workspacePath: string;
  workspaceIdentity?: string;
  snapshot: WorkflowWorkbenchSnapshot;
  runDetails?: readonly WorkflowRunDetail[];
  onCommand?: (command: WorkflowCommand) => Promise<void>;
  onRefresh?: () => void;
  onInspectSubagent?: (runId: string, taskId: string) => Promise<WorkflowRunDetail>;
  onSignal: (input: WorkflowSignalInput) => Promise<void>;
  onAnswerQuestion: (input: WorkflowAnswerInput) => Promise<void>;
  onOpenPullRequest?: (input: { workspaceKey: string; runId: string; url: string }) => void;
}
