// Main → window relay of the local MCP bridge (specs/mcp-server-mode.md, "Ownership"): Main asks a
// window's renderer and waits for its answer. It keeps nothing but the requests in flight, each
// with a timeout; a closed window fails its requests. Electron-free.
import { randomUUID } from "node:crypto";
import {
  MCP_BRIDGE_WINDOW_TIMEOUT_MS,
  mcpBridgeError,
  type McpBridgeError,
  type McpBridgeMethod,
  type McpBridgeWindowOnlyMethod,
  type McpBridgeWindowRequest,
  type McpBridgeWindowResponse,
} from "@orvlet/shared/mcp-bridge";

export type McpBridgeWindowOutcome =
  | { ok: true; result: unknown }
  | {
      ok: false;
      error: McpBridgeError;
      /** Main-only transport evidence; never supplied by a renderer or external client. */
      delivery?: "not-sent" | "answered";
    };

export interface McpBridgeRelayDeps {
  /** Main windows whose renderer is ready, front to back. */
  windowOrder(): number[];
  send(windowId: number, request: McpBridgeWindowRequest): boolean;
  timeoutMs?: number;
}

interface Pending {
  windowId: number;
  timer: ReturnType<typeof setTimeout>;
  resolve: (outcome: McpBridgeWindowOutcome) => void;
}

export class McpBridgeRelay {
  private readonly pending = new Map<string, Pending>();

  constructor(private readonly deps: McpBridgeRelayDeps) {}

  windows(): number[] {
    return this.deps.windowOrder();
  }

  ask(
    windowId: number,
    method: McpBridgeMethod | McpBridgeWindowOnlyMethod,
    params: unknown,
    signal?: AbortSignal,
    origin?: "shortcut",
    expiresAt?: number,
    /** Overrides the per-request window timeout (a card that waits on the user, e.g. `secrets.request`). */
    timeoutMs?: number,
  ): Promise<McpBridgeWindowOutcome> {
    return new Promise((resolve) => {
      const requestId = randomUUID();
      const settle = (outcome: McpBridgeWindowOutcome) => {
        const entry = this.pending.get(requestId);
        if (!entry) return;
        clearTimeout(entry.timer);
        this.pending.delete(requestId);
        signal?.removeEventListener("abort", onAbort);
        resolve(outcome);
      };
      const onAbort = () =>
        settle({ ok: false, error: mcpBridgeError("unavailable", "The request was cancelled.") });
      const timer = setTimeout(
        () => settle({ ok: false, error: mcpBridgeError("unavailable", "Orvlet did not answer.") }),
        Math.max(
          0,
          Math.min(
            timeoutMs ?? this.deps.timeoutMs ?? MCP_BRIDGE_WINDOW_TIMEOUT_MS,
            (expiresAt ?? Infinity) - Date.now(),
          ),
        ),
      );
      this.pending.set(requestId, { windowId, timer, resolve: settle });
      if (signal?.aborted) {
        onAbort();
        return;
      }
      signal?.addEventListener("abort", onAbort, { once: true });
      try {
        if (
          !this.deps.send(windowId, {
            requestId,
            method,
            params,
            ...(origin ? { origin } : {}),
            ...(expiresAt ? { expiresAt } : {}),
          })
        ) {
          settle({
            ok: false,
            error: mcpBridgeError("unavailable", "The Orvlet window is not available."),
            delivery: "not-sent",
          });
        }
      } catch {
        // Delivery is uncertain if the transport throws. Settle and remove the pending request.
        settle({
          ok: false,
          error: mcpBridgeError("unavailable", "The Orvlet window connection failed."),
        });
      }
    });
  }

  /** A window's answer; answers from another window than the one asked are ignored. */
  resolve(windowId: number, response: McpBridgeWindowResponse): void {
    const entry = this.pending.get(response.requestId);
    if (!entry || entry.windowId !== windowId) return;
    entry.resolve(
      response.ok
        ? { ok: true, result: response.result }
        : { ok: false, error: response.error, delivery: "answered" },
    );
  }

  forgetWindow(windowId: number): void {
    for (const entry of this.pending.values()) {
      if (entry.windowId === windowId) {
        entry.resolve({
          ok: false,
          error: mcpBridgeError("unavailable", "The Orvlet window closed."),
        });
      }
    }
  }

  failAll(message: string): void {
    for (const entry of this.pending.values()) {
      entry.resolve({ ok: false, error: mcpBridgeError("unavailable", message) });
    }
  }
}
