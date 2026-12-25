// Rooms (specs/model-rooms.md): what the room engine needs from the outside world. The Local Host
// wires these to the agent connection and the room files; tests pass fakes.
import type { ModelSelection } from "@orvlet/shared";
import type {
  RoomSnapshot,
  RoomTurnParams,
  RoomTurnProgress,
  RoomTurnResult,
} from "@orvlet/shared/model-rooms";
import type { RoomWorkspaceRef } from "../contract.js";

export type RoomTurnRequestParams = Omit<RoomTurnParams, "workspace" | "operationId">;

export interface RoomAgentPort {
  /** Runs one participant request in the workspace's agent process; rejects on abort. */
  runTurn(
    request: { workspace: RoomWorkspaceRef; operationId: string; parentTaskId?: string; params: RoomTurnRequestParams },
    options: { signal: AbortSignal; onProgress: (progress: RoomTurnProgress) => void },
  ): Promise<RoomTurnResult>;
  /** Forwards the user's answer to a pending tool approval of a turn in flight. */
  answerApproval(
    workspace: RoomWorkspaceRef,
    answer: { operationId: string; requestId: string; decision: "allow" | "deny" },
  ): Promise<void>;
  /**
   * The local lane of a model: the origin of its model server when that server is on this Mac or
   * the local network (requests to one local server run one at a time), else null.
   */
  localLaneKey(selection: ModelSelection): Promise<string | null>;
}

export interface RoomStorePort {
  list(): Promise<RoomSnapshot[]>;
  write(room: RoomSnapshot): Promise<void>;
  remove(roomId: string): Promise<void>;
}

export interface RoomLogger {
  info(message: string, details?: Record<string, unknown>): void;
  warn(message: string, details?: Record<string, unknown>): void;
}

export interface RoomEngineDeps {
  store: RoomStorePort;
  agent: RoomAgentPort;
  /** The workspace of global rooms (the No project conversation folder). */
  defaultWorkspace: () => RoomWorkspaceRef;
  now?: () => number;
  newId?: () => string;
  logger?: RoomLogger;
}
