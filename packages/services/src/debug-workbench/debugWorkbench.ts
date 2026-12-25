// The Run and Debug workbench services of the Local Host (specs/debug-workbench.md,
// specs/test-explorer.md). Requests are validated with `@orvlet/shared/debug-workbench`.
import type { Event } from "@orvlet/rpc";
import { ServiceChannels } from "@orvlet/shared";
import type {
  DebugAdapterInfo,
  DebugAttachRequest,
  DebugBreakpointTarget,
  DebugControlRequest,
  DebugEvaluateRequest,
  DebugEvaluateResult,
  DebugLaunchRequest,
  DebugScope,
  DebugSessionRequest,
  DebugVariable,
  DebugWorkbenchSnapshot,
  DebugWorkspace,
  TestExplorerSnapshot,
  TestRunRequest,
  SavePipelineRequest,
  TestScaffoldResult,
  WorkspaceTasksSnapshot,
} from "@orvlet/shared/debug-workbench";
import { createServiceDescriptor } from "../descriptors.js";

export interface IDebugWorkbenchService {
  /** Debuggers found on this Mac (cached; `refresh` detects again). */
  listAdapters(request?: { refresh?: boolean }): Promise<DebugAdapterInfo[]>;
  /** Snapshots of one workspace key; the current snapshot is delivered first. */
  onDynamicState(workspaceKey: string): Event<DebugWorkbenchSnapshot>;
  getState(request: { workspace: DebugWorkspace }): Promise<DebugWorkbenchSnapshot>;
  toggleBreakpoint(request: DebugBreakpointTarget): Promise<void>;
  setBreakpointCondition(request: DebugBreakpointTarget & { condition: string }): Promise<void>;
  removeBreakpoint(request: DebugBreakpointTarget): Promise<void>;
  clearBreakpoints(request: { workspace: DebugWorkspace }): Promise<void>;
  launch(request: DebugLaunchRequest): Promise<{ sessionId: string }>;
  attach(request: DebugAttachRequest): Promise<{ sessionId: string }>;
  control(request: DebugControlRequest): Promise<void>;
  stop(request: DebugSessionRequest): Promise<void>;
  scopes(request: DebugSessionRequest & { frameId: number }): Promise<DebugScope[]>;
  variables(request: DebugSessionRequest & { variablesReference: number }): Promise<DebugVariable[]>;
  evaluate(request: DebugEvaluateRequest): Promise<DebugEvaluateResult>;
  /** Removes an ended session from the snapshot. */
  clearEnded(request: { workspace: DebugWorkspace }): Promise<void>;
}

export const IDebugWorkbenchService = createServiceDescriptor<IDebugWorkbenchService>(ServiceChannels.DebugWorkbench);

export interface ITestExplorerService {
  onDynamicState(workspaceKey: string): Event<TestExplorerSnapshot>;
  getState(request: { workspace: DebugWorkspace }): Promise<TestExplorerSnapshot>;
  /** Scans the workspace for node:test files (read-only). */
  discover(request: { workspace: DebugWorkspace }): Promise<void>;
  run(request: TestRunRequest): Promise<{ runId: string }>;
  cancel(request: { workspace: DebugWorkspace; runId: string }): Promise<void>;
  /** Creates or extends a test file for a source's exported functions (specs/test-explorer.md). */
  scaffold(request: { workspace: DebugWorkspace; path: string }): Promise<TestScaffoldResult>;
  /** Starts one test (or suite, or file) under the Run and Debug session. */
  debug(request: { workspace: DebugWorkspace; itemId: string }): Promise<{ sessionId: string }>;
}

export const ITestExplorerService = createServiceDescriptor<ITestExplorerService>(ServiceChannels.TestExplorer);

/** Workspace tasks in terminal tabs and task pipelines (specs/workspace-tasks.md). */
export interface IWorkspaceTaskService {
  onDynamicState(workspaceKey: string): Event<WorkspaceTasksSnapshot>;
  getState(request: { workspace: DebugWorkspace }): Promise<WorkspaceTasksSnapshot>;
  discover(request: { workspace: DebugWorkspace }): Promise<void>;
  /** A one-time launch id for a terminal tab that runs the task. */
  prepareTerminal(request: { workspace: DebugWorkspace; taskId: string }): Promise<{ launchId: string; title: string }>;
  savePipeline(request: SavePipelineRequest): Promise<{ id: string }>;
  deletePipeline(request: { workspace: DebugWorkspace; id: string }): Promise<void>;
  runPipeline(request: { workspace: DebugWorkspace; id: string }): Promise<{ runId: string }>;
  cancelPipeline(request: { workspace: DebugWorkspace; runId: string }): Promise<void>;
  /** Saves the shadow checks and whether they run after changes (specs/workspace-tasks.md). */
  setShadowChecks(request: { workspace: DebugWorkspace; checks: string[]; auto: boolean }): Promise<void>;
  runShadowCheck(request: { workspace: DebugWorkspace }): Promise<{ runId: string }>;
  cancelShadowCheck(request: { workspace: DebugWorkspace; runId: string }): Promise<void>;
}

export const IWorkspaceTaskService = createServiceDescriptor<IWorkspaceTaskService>(ServiceChannels.WorkspaceTasks);
