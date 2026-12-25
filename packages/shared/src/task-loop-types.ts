// Task-loop contract declarations (specs/task-loops.md "Ownership"). No runtime owner or parser.
import type { RalphStageResult, TaskLoopCheck } from "./ralph-stages.js";

export type TaskLoopKind = "interval" | "heartbeat" | "ralph";

export type TaskLoopStatus =
  | "running"
  | "waiting"
  | "waiting-for-task"
  | "waiting-for-approval"
  | "checking"
  | "check-approval"
  | "passed"
  | "finished"
  | "check-failed"
  | "stopped"
  | "failed";

export interface TaskLoopBudget {
  tokens?: number;
  costUsd?: number;
}

export interface TaskLoopIteration {
  n: number;
  startedAt: number;
  endedAt?: number;
  outcome?: "succeeded" | "failed" | "stopped";
  error?: string;
  /** Heartbeat: the delay chosen for the next iteration. */
  nextDelayMs?: number;
  check?: {
    exitCode: number | null;
    timedOut: boolean;
    outputTail: string;
    durationMs: number;
    /** Named verification stages: each stage's result (the failing stage's exit code and output above). */
    stages?: RalphStageResult[];
  };
}

export interface TaskLoopSnapshot {
  loopId: string;
  kind: TaskLoopKind;
  taskId: string;
  workspaceKey: string;
  workspacePath: string;
  workspaceIdentity?: string;
  prompt: string;
  status: TaskLoopStatus;
  iteration: number;
  maxIterations: number;
  intervalMs?: number;
  bounds?: { minMs: number; maxMs: number };
  nextRunAt?: number;
  errorStreak: number;
  budget?: TaskLoopBudget;
  spent?: { tokens: number; costUsd: number | null };
  /** /repair reuses the Ralph owner but checks before its first agent turn. */
  repair?: true;
  initialCheck?: TaskLoopIteration["check"];
  receiptError?: string;
  check?: TaskLoopCheck;
  history: TaskLoopIteration[];
  stopReason?: string;
  startedAt: number;
  updatedAt: number;
}

/** A parsed composer command, before the task and workspace are attached. */
export type TaskLoopCommand =
  | { kind: "interval"; intervalMs: number; prompt: string; maxIterations: number; budget?: TaskLoopBudget }
  | {
      kind: "heartbeat";
      bounds: { minMs: number; maxMs: number };
      prompt: string;
      maxIterations: number;
      budget?: TaskLoopBudget;
    }
  | {
      kind: "ralph";
      repair?: true;
      check: Omit<TaskLoopCheck, "sandbox">;
      prompt: string;
      maxIterations: number;
      budget?: TaskLoopBudget;
    };

export type TaskLoopCommandName = "loop" | "heartbeat" | "ralph" | "repair";

export type ParsedTaskLoopCommand =
  | { ok: true; name: TaskLoopCommandName; command: TaskLoopCommand }
  | { ok: false; name: TaskLoopCommandName; message: string };

export interface StartTaskLoopRequest {
  taskId: string;
  workspacePath: string;
  workspaceIdentity?: string;
  command: TaskLoopCommand;
  /** /ralph: the exact check command the user confirmed in the start dialog. */
  approvedCheckCommand?: string;
}

/** What the /ralph start dialog shows before anything runs. */
export type RalphCheckPreflight =
  | {
      ok: true;
      /** The task's current permission mode id. */
      mode: string | null;
      /** How the check will be approved: by a rule, by Full access, by this dialog, or before every run. */
      approval: "rule-allow" | "full-access" | "this-dialog" | "every-run";
      /** The project rule that decides, when one does. */
      rule?: string;
      sandbox: string;
    }
  | { ok: false; reason: string };
