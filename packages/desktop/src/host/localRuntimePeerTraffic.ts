// Opt-in measurement of the traffic between two windows' Hosts on a local runtime peer port (row 3366,
// specs/desktop-windows.md). Enabled with ORVLET_TRACE_STREAM_DELIVERY=1, like the task realtime bus
// trace; otherwise the port is returned unchanged. Logs counts and sizes only, never message content.
import type { MessagePortLike, MessagePortPayload } from "@orvlet/rpc";

const REPORT_INTERVAL_MS = 1_000;

interface Direction {
  messages: number;
  bytes: number;
  maxMessageBytes: number;
  postMs: number;
}

const emptyDirection = (): Direction => ({ messages: 0, bytes: 0, maxMessageBytes: 0, postMs: 0 });

function payloadBytes(data: MessagePortPayload): number {
  return data instanceof Uint8Array ? data.byteLength : 0;
}

export function traceLocalRuntimePeerPort(
  port: MessagePortLike,
  role: "owner" | "peer",
  _workspaceKey: string,
  log: (message: string, details?: Record<string, unknown>) => void,
  enabled = process.env.ORVLET_TRACE_STREAM_DELIVERY === "1",
): MessagePortLike {
  if (!enabled) return port;
  let sent = emptyDirection();
  let received = emptyDirection();
  const timer = setInterval(() => {
    if (sent.messages === 0 && received.messages === 0) return;
    log("[local-runtime] peer port traffic", {
      role,
      intervalMs: REPORT_INTERVAL_MS,
      sent: { ...sent, postMs: Math.round(sent.postMs * 1000) / 1000 },
      received: { messages: received.messages, bytes: received.bytes, maxMessageBytes: received.maxMessageBytes },
    });
    sent = emptyDirection();
    received = emptyDirection();
  }, REPORT_INTERVAL_MS);
  timer.unref?.();
  const count = (direction: Direction, data: MessagePortPayload, elapsedMs = 0) => {
    const bytes = payloadBytes(data);
    direction.messages += 1;
    direction.bytes += bytes;
    direction.maxMessageBytes = Math.max(direction.maxMessageBytes, bytes);
    direction.postMs += elapsedMs;
  };
  const listeners = new Map<(event: { data: MessagePortPayload }) => void, (event: { data: MessagePortPayload }) => void>();
  return {
    addEventListener(type, listener) {
      const counted = (event: { data: MessagePortPayload }) => {
        count(received, event.data);
        listener(event);
      };
      listeners.set(listener, counted);
      port.addEventListener(type, counted);
    },
    removeEventListener(type, listener) {
      port.removeEventListener(type, listeners.get(listener) ?? listener);
      listeners.delete(listener);
    },
    postMessage(data) {
      const startedAt = performance.now();
      port.postMessage(data);
      count(sent, data, performance.now() - startedAt);
    },
    start: () => port.start(),
    close() {
      clearInterval(timer);
      port.close();
    },
  };
}
