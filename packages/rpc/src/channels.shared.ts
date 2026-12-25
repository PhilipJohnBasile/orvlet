import type { CancellationToken, Event } from "./foundation.js";

export interface IChannel {
  call<T>(command: string, arg?: any, cancellationToken?: CancellationToken): Promise<T>;
  listen<T>(event: string, arg?: any): Event<T>;
}

export interface IServerChannel<TContext = string> {
  call<T>(
    ctx: TContext,
    command: string,
    arg?: any,
    cancellationToken?: CancellationToken,
  ): Promise<T>;
  listen<T>(ctx: TContext, event: string, arg?: any): Event<T>;
}

export const enum RequestType {
  Promise = 100,
  PromiseCancel = 101,
  EventListen = 102,
  EventDispose = 103,
}

export const enum ResponseType {
  Initialize = 200,
  PromiseSuccess = 201,
  PromiseError = 202,
  PromiseErrorObj = 203,
  EventFire = 204,
  EventError = 205,
}

export const RPC_ERROR_PASSTHROUGH_KEYS = [
  "code",
  "kind",
  "status",
  "retryAfterMs",
  "data",
  "detail",
  "details",
  "taskId",
  "traceId",
] as const;

export interface IRpcSerializedError {
  message: string;
  name: string;
  stack?: string[];
  code?: unknown;
  kind?: unknown;
  status?: unknown;
  retryAfterMs?: unknown;
  data?: unknown;
  detail?: unknown;
  details?: unknown;
  taskId?: unknown;
  traceId?: unknown;
}

export type IRawResponse =
  | { type: ResponseType.Initialize }
  | { type: ResponseType.PromiseSuccess; id: number; data: any }
  | { type: ResponseType.PromiseError; id: number; data: IRpcSerializedError }
  | { type: ResponseType.PromiseErrorObj; id: number; data: any }
  | { type: ResponseType.EventFire; id: number; data: any }
  | { type: ResponseType.EventError; id: number; data: IRpcSerializedError };

export type IHandler = (response: IRawResponse) => void;

export interface IChannelServer<TContext = string> {
  registerChannel(channelName: string, channel: IServerChannel<TContext>): void;
  ready?(): void;
}

export interface IChannelClient {
  getChannel<T extends IChannel>(channelName: string): T;
}

export function serializeRpcError(error: unknown): IRpcSerializedError {
  const rpcErrorPayload: IRpcSerializedError =
    error instanceof Error
      ? {
          message: error.message,
          name: error.name,
          ...(error.stack ? { stack: error.stack.split("\n") } : {}),
        }
      : {
          name: "Error",
          message:
            typeof error === "object" &&
            error !== null &&
            typeof (error as Record<string, unknown>).message === "string"
              ? ((error as Record<string, unknown>).message as string)
              : String(error),
        };

  if (typeof error === "object" && error !== null) {
    const errorRecord = error as Record<string, unknown>;
    if (!(error instanceof Error) && typeof errorRecord.name === "string" && errorRecord.name.length > 0) {
      rpcErrorPayload.name = errorRecord.name;
    }
    for (const key of RPC_ERROR_PASSTHROUGH_KEYS) {
      const value = errorRecord[key];
      if (value !== undefined) {
        rpcErrorPayload[key] = value;
      }
    }
  }

  return rpcErrorPayload;
}
