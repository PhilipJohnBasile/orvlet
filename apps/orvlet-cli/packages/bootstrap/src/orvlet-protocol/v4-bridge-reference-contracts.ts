import type { createSessionPhaseRecorder } from "./stored-session-phase.js";
import type { V4CommandExecutor } from "../orvlet-protocol-v4/commands/executor.js";
import type { V4CommandCoreHost } from "../orvlet-protocol-v4/commands/types.js";
import type { PersistentCommandIndex } from "../orvlet-protocol-v4/persistent-command-index.js";
import type {
  OrvletProtocolAgentServerContext,
  OrvletProtocolSessionRecord,
  createProtocolLogger,
} from "./server-types.js";
import type { createStoredSessionSummariesReader } from "./v4-bridge-stored-summaries.js";

export interface V4CoreBridgeReferences {
  readonly context: OrvletProtocolAgentServerContext;
  readonly persistentCommands: PersistentCommandIndex;
  getCoreHost(): V4CommandCoreHost;
  readonly getWorkspaceSetupReadiness: NonNullable<V4CommandCoreHost["getWorkspaceSetupReadiness"]>;
  readonly watchWorkspaceSetup: NonNullable<V4CommandCoreHost["watchWorkspaceSetup"]>;
  readonly autoDrainV4QueueIfReady: (record: OrvletProtocolSessionRecord) => Promise<void>;
}

export interface V4GatewayBridgeReferences extends V4CoreBridgeReferences {
  readonly log: ReturnType<typeof createProtocolLogger>;
  readonly sessionPhaseRecorder: ReturnType<typeof createSessionPhaseRecorder>;
  readonly loadStoredSessionSummaries: ReturnType<typeof createStoredSessionSummariesReader>;
  getNativeExecutor(): V4CommandExecutor;
}
