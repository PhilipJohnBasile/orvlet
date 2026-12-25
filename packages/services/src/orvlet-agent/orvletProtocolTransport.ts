import type { Event, IDisposable } from "@orvlet/rpc";
import type { OrvletProtocolMessage } from "@orvlet/shared";

export type OrvletProtocolTransportKind = "stdio" | "websocket" | "memory";

export interface OrvletProtocolTransportClosedEvent {
  code?: number | null;
  signal?: NodeJS.Signals | null;
  reason?: string;
}

export interface OrvletProtocolTransport extends IDisposable {
  readonly kind: OrvletProtocolTransportKind;
  readonly onMessage: Event<OrvletProtocolMessage>;
  readonly onClose: Event<OrvletProtocolTransportClosedEvent>;
  send(message: OrvletProtocolMessage): Promise<void>;
  disposeAndWait?(): Promise<void>;
}
