import type { OrvletProcessDiagnostic } from "@orvlet/shared/process-diagnostic";

export interface RuntimeProcessSpawnEvent {
  /** The process of swimming (such as mcp-status); The lack of chat The Swimming Pool cwd, same command more of lane The process is based on it. */
  lane?: string;
  pid: number;
  provider: string;
  workspacePath: string;
  command: string;
  args: string[];
  startedAt: number;
  runtimeGeneration: number;
  runtimeInstanceId: string;
}

export interface RuntimeProcessReadyEvent {
  /** The process of swimming (such as mcp-status); The lack of chat The Swimming Pool cwd, same command more of lane The process is based on it. */
  lane?: string;
  pid: number;
  provider: string;
  workspacePath: string;
  readyAt: number;
  startupDurationMs: number;
  runtimeGeneration: number;
  runtimeInstanceId: string;
}

export interface RuntimeProcessExitEvent {
  /** The process of swimming (such as mcp-status); The lack of chat The Swimming Pool cwd, same command more of lane The process is based on it. */
  lane?: string;
  pid: number;
  provider: string;
  workspacePath: string;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  endedAt: number;
  terminationKind: "expected" | "unexpected" | "watchdog_recycle";
  terminationReason?: string;
  runtimeReady: boolean;
  runtimeGeneration: number;
  runtimeInstanceId: string;
  uptimeMs: number;
  stderrLineCount: number;
  stderrTail?: string[];
}

export interface RuntimeProcessErrorEvent {
  /** The process of swimming (such as mcp-status); The lack of chat The Swimming Pool cwd, same command more of lane The process is based on it. */
  lane?: string;
  pid: number | null;
  provider: string;
  workspacePath: string;
  command: string;
  args: string[];
  errorName: string;
  errorCode?: string;
  errorMessage: string;
  errorStack?: string;
  runtimeGeneration: number;
  runtimeInstanceId: string;
  occurredAt: number;
}

export interface RuntimeProcessLifecycleReporter {
  onSpawn(event: RuntimeProcessSpawnEvent): void;
  onReady?(event: RuntimeProcessReadyEvent): void;
  onExit(event: RuntimeProcessExitEvent): void;
  onError?(event: RuntimeProcessErrorEvent): void;
  onException?(event: RuntimeProcessExceptionEvent): void;
}

export interface RuntimeProcessExceptionEvent {
  lane?: string;
  pid: number;
  provider: string;
  workspacePath: string;
  runtimeGeneration: number;
  runtimeInstanceId: string;
  diagnostic: OrvletProcessDiagnostic;
}

export interface RuntimeTaskCountChangedEvent {
  runningTaskCount: number;
  /** Titles of the running local tasks, when the task index knows them (close/quit prompt). */
  runningTaskTitles?: readonly string[];
}

export interface RuntimeTaskReporter {
  onRunningTaskCountChanged(event: RuntimeTaskCountChangedEvent): void;
}
