// /loop, /heartbeat and /ralph loops of local tasks (specs/task-loops.md). Local Host only.
import type { Event } from "@orvlet/rpc";
import {
  ServiceChannels,
  type RalphCheckPreflight,
  type StartTaskLoopRequest,
  type TaskLoopSnapshot,
} from "@orvlet/shared";
import { createServiceDescriptor } from "../descriptors.js";

export type { VerifiedFixSummary } from "./verifiedFixMemory.js";
export interface TaskLoopWorkspaceRef {
  workspacePath: string;
  workspaceIdentity?: string;
}

export interface ITaskLoopService {
  /** Starts a loop; refusals are English errors (bounds, one loop per task, Ralph approval). */
  startLoop(request: StartTaskLoopRequest): Promise<TaskLoopSnapshot>;
  /** Ends the loop; a running turn keeps running. */
  stopLoop(params: { loopId: string }): Promise<TaskLoopSnapshot | null>;
  /** Runs a Ralph check that waits for approval (a project `ask` rule), this run only. */
  approveCheck(params: { loopId: string }): Promise<TaskLoopSnapshot | null>;
  listLoops(ref?: TaskLoopWorkspaceRef): Promise<TaskLoopSnapshot[]>;
  /** Inert store history, including after restart; never resumes an active loop. */
  readRepairHistory?(ref: TaskLoopWorkspaceRef & { taskId: string }): Promise<import("@orvlet/shared").RepairHistoryResult>;
  /** Opt-in verified repair memory of a project (specs/verified-repair-memory.md). */
  listVerifiedFixes?(ref: TaskLoopWorkspaceRef): Promise<import("./verifiedFixMemory.js").VerifiedFixSummary[]>;
  deleteVerifiedFix?(params: TaskLoopWorkspaceRef & { entryId: string }): Promise<{ removed: boolean }>;
  /** Deletes the fixes of one project, or of every project when `workspace` is omitted. */
  forgetVerifiedFixes?(params: { workspace?: TaskLoopWorkspaceRef }): Promise<{ removed: number }>;
  /** What the /ralph start dialog shows: mode, deciding rule, approval kind and sandbox. */
  /** `commands`: the stage commands of named verification stages (specs/task-loops.md); each is tested. */
  describeCheck(request: TaskLoopWorkspaceRef & { taskId: string; command: string; commands?: string[] }): Promise<RalphCheckPreflight>;
  readonly onDidChangeLoop: Event<TaskLoopSnapshot>;
}

export const ITaskLoopService = createServiceDescriptor<ITaskLoopService>(ServiceChannels.TaskLoops);
