export type {
  RoutedSessionMessageRequest as SessionMessageSendRequested,
  RoutedSessionMessageResult as SessionMessageDeliveryResult,
} from "@orvlet/shared";

import type { RoutedSessionMessageRequest, RoutedSessionMessageResult } from "@orvlet/shared";

/** Source-side waiters. Main owns the route and the target Host owns admission. */
export function createSessionMailbox() {
  const pending = new Map<
    string,
    {
      request: RoutedSessionMessageRequest;
      resolve(result: RoutedSessionMessageResult): void;
      reject(error: unknown): void;
    }
  >();
  let closed = false;
  return {
    async send(
      request: RoutedSessionMessageRequest,
      forward: (request: RoutedSessionMessageRequest) => void | Promise<void>,
    ) {
      if (closed) throw new Error("Session message host closed.");
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await new Promise<RoutedSessionMessageResult>((resolve, reject) => {
          pending.set(request.requestId, { request, resolve, reject });
          timer = setTimeout(() => reject(new Error("Session message receipt timed out.")), 35_000);
          Promise.resolve(forward(request)).catch(reject);
        });
      } finally {
        clearTimeout(timer);
        pending.delete(request.requestId);
      }
    },
    settle(result: RoutedSessionMessageResult) {
      const waiter = pending.get(result.requestId);
      if (
        waiter?.request.messageId === result.messageId &&
        waiter.request.fromSessionId === result.sessionId
      ) {
        waiter.resolve(result);
      }
    },
    dispose() {
      closed = true;
      for (const waiter of pending.values())
        waiter.reject(new Error("Session message host closed."));
      pending.clear();
    },
  };
}
