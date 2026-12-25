import type { OrvletProtocolMethod } from "@orvlet/shared";
import {
  ProtocolRequestError,
  type ParamsSchema,
  type OrvletProtocolClientRequestOptions,
} from "./server-types.js";
import type { PendingClientRequest, ProtocolClientRequestOwner } from "./server-operation-contracts.js";

const MAX_CLIENT_REQUEST_REANNOUNCE_INTERVAL_MS = 10_000;

export function requestProtocolClient<T>(
  owner: ProtocolClientRequestOwner,
    method: OrvletProtocolMethod,
    params: unknown,
    resultSchema: ParamsSchema<T>,
    options?: OrvletProtocolClientRequestOptions,
  ): Promise<T> {
    if (owner.disconnectError()) {
      throw owner.disconnectError();
    }
    if (!owner.sink()) {
      throw new ProtocolRequestError(-32020, `No Orvlet Protocol client is attached for ${method}`);
    }

    return new Promise<T>((resolve, reject) => {
      let active = true;
      const pending: PendingClientRequest<T> = {
        method,
        reject: (error) => {
          cleanup();
          reject(error);
        },
        resolve: (value) => {
          cleanup();
          resolve(value);
        },
        resultSchema,
        requestKeys: new Set(),
        signal: options?.signal,
      };
      const cleanup = () => {
        active = false;
        owner.cleanupClientRequest(pending);
      };
      pending.abortHandler = () => {
        cleanup();
        reject(new ProtocolRequestError(-32021, `Client request cancelled: ${method}`));
      };
      if (options?.signal?.aborted) {
        pending.abortHandler();
        return;
      }
      if (options?.timeoutMs !== undefined) {
        pending.timeout = setTimeout(() => {
          cleanup();
          reject(
            new ProtocolRequestError(-32022, `Client request timed out: ${method}`, {
              timeoutMs: options.timeoutMs,
            }),
          );
        }, options.timeoutMs);
      }
      options?.signal?.addEventListener("abort", pending.abortHandler, { once: true });
      const sendClientRequest = () => {
        if (!active) {
          return;
        }
        const id = `server-${owner.nextRequestId()}`;
        const key = String(id);
        pending.requestKeys.add(key);
        owner.pendingClientRequests.set(key, pending as PendingClientRequest<unknown>);
        owner.sink()?.({
          id,
          method,
          params,
          ...(options?.trace ? { trace: options.trace } : {}),
        });
      };
      sendClientRequest();
      const reannounceIntervalMs =
        options?.reannounceIntervalMs !== undefined &&
        Number.isFinite(options.reannounceIntervalMs) &&
        options.reannounceIntervalMs > 0
          ? Math.floor(options.reannounceIntervalMs)
          : undefined;
      if (reannounceIntervalMs !== undefined) {
        let nextReannounceIntervalMs = reannounceIntervalMs;
        const scheduleReannounce = () => {
          if (!active) return;
          pending.reannounceTimer = setTimeout(() => {
            if (!active) {
              return;
            }
            sendClientRequest();
            nextReannounceIntervalMs = Math.min(
              nextReannounceIntervalMs * 2,
              MAX_CLIENT_REQUEST_REANNOUNCE_INTERVAL_MS,
            );
            scheduleReannounce();
          }, nextReannounceIntervalMs);
        };
        scheduleReannounce();
      }
    });
  }
