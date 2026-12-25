import type { RoomTurnApprovals } from "./room-turn-operation.js";
import type {
  OrvletProtocolNotification,
  OrvletProtocolRequest,
  OrvletProtocolRequestId,
} from "@orvlet/shared";
import type { ParamsSchema, OrvletProtocolAgentServerContext } from "./server-types.js";

export type OrvletProtocolOutboundMessage = OrvletProtocolNotification | OrvletProtocolRequest;

export interface OrvletProtocolPostResponseBatch {
  readonly messages: readonly OrvletProtocolOutboundMessage[];
  commit(): boolean;
}

export interface PendingClientRequest<T> {
  method: string;
  reject: (error: Error) => void;
  resolve: (value: T) => void;
  resultSchema: ParamsSchema<T>;
  requestKeys: Set<string>;
  signal?: AbortSignal;
  timeout?: ReturnType<typeof setTimeout>;
  reannounceTimer?: ReturnType<typeof setTimeout>;
  abortHandler?: () => void;
}

export interface ProtocolDispatchOwner {
  readonly context: OrvletProtocolAgentServerContext;
  readonly postResponseOutbox: Map<OrvletProtocolRequestId, OrvletProtocolPostResponseBatch>;
  readonly roomTurnApprovals: RoomTurnApprovals;
  requireV4Gateway(): NonNullable<OrvletProtocolAgentServerContext["v4Gateway"]>;
  withPluginOperationSignal<T>(request: OrvletProtocolRequest, run: (signal?: AbortSignal) => Promise<T>): Promise<T>;
  cancelPluginOperation(params: unknown): { operationId: string; cancelled: boolean };
  withWorkspaceGenerateTextSignal<T>(request: OrvletProtocolRequest, run: (signal?: AbortSignal) => Promise<T>): Promise<T>;
  cancelWorkspaceGenerateText(params: unknown): { operationId: string; cancelled: boolean };
}

export interface ProtocolClientRequestOwner {
  readonly pendingClientRequests: Map<string, PendingClientRequest<unknown>>;
  disconnectError(): Error | undefined;
  sink(): ((message: OrvletProtocolOutboundMessage) => void) | undefined;
  nextRequestId(): number;
  cleanupClientRequest<T>(pending: PendingClientRequest<T>): void;
}
