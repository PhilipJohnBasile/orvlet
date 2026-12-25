import type {
  createTurnId,
  TurnMachineImpl,
  MessageId,
  QueryId,
  SessionEvent,
  SessionGoal,
  TurnState,
} from "../deps.js";
import type {
  parseCompactCommand,
  parseHandoffFileCommand,
  parseRewindCommand,
} from "../helpers/index.js";
import type {
  ActiveTurnSteeringState,
  ExecuteTurnOptions,
  TurnResult,
} from "../types.js";
import type { AgentRuntimeInternal } from "../internal.js";
import type { RegularTurnLoopState } from "./turn-loop-state.js";
import type { createTurnModel } from "./turn-model.js";
import type { parseWorkingFolderCommand } from "./working-folder.js";

export const PRIVATE_SHELL_EXTERNAL_AGENT_REPLY =
  "Private shell commands (!!) are not available in a task run by an external agent. Nothing was sent.";
export const TARGET_RUN_HEARTBEAT_MS = 15_000;


export type TurnCommandFrame = {
  admittedModelSelection: ReturnType<AgentRuntimeInternal["getSessionModelSelection"]>;
  submissionIntent: ExecuteTurnOptions["intent"];
  turnMachine: TurnMachineImpl;
  activeTurn: ActiveTurnSteeringState | undefined;
  startedTarget: SessionGoal | null;
  targetRunHeartbeat: ReturnType<typeof setInterval> | undefined;
  userMessageId: MessageId | undefined;
  loopState: RegularTurnLoopState | undefined;
  shouldRetryTitleGenerationAfterTurn: boolean;
  turnPhase: string;
  turnFailureHandled: boolean;
};
export type TurnCommandContext = {
  input: string;
  attachments: TurnState["attachments"] | undefined;
  options: ExecuteTurnOptions | undefined;
  admittedSessionSelection: ReturnType<AgentRuntimeInternal["getSessionModelSelection"]>;
  admittedOutputStyle: AgentRuntimeInternal["config"]["outputStyle"];
  compactInstructions: ReturnType<typeof parseCompactCommand>;
  handoffFileCommand: ReturnType<typeof parseHandoffFileCommand>;
  rewindCommand: ReturnType<typeof parseRewindCommand>;
  reloadCommand: boolean;
  resetCacheCommand: boolean;
  workingFolderCommand: ReturnType<typeof parseWorkingFolderCommand>;
  decideCommand: import("../../decision/decision.js").DecideCommand | null;
  turnId: ReturnType<typeof createTurnId>;
  queryId: QueryId;
  displayInput: string;
  privateShellMessage: boolean;
  turnTraceContext: AgentRuntimeInternal["rootTraceContext"];
  traceId: AgentRuntimeInternal["rootTraceContext"]["traceId"];
  turnStartedAtMs: number;
  targetRunInputID: string;
  events: SessionEvent[];
  turnAbortSignal: AbortSignal;
  startTurnPhase: (phase: string) => number;
  completeTurnPhase: (phase: string, startedAt: number) => void;
};
export type TurnCommandPreparation =
  | { kind: "completed"; result: TurnResult }
  | { kind: "regular"; admittedModel: ReturnType<typeof createTurnModel> | undefined };
