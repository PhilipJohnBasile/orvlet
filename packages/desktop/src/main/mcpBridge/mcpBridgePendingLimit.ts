// How many bridge requests may wait for the user at once (specs/mcp-server-mode.md, "Starting a
// task" and "Sending a message to a task"): task starts and messages are counted together, at most
// one per client connection and three in total; the others are refused at once, so a client cannot
// stack sheets. Electron-free.
import { mcpBridgeError } from "@orvlet/shared/mcp-bridge";
import { McpBridgeRequestError } from "./mcpBridgeServer.js";

export const MCP_BRIDGE_MAX_PENDING_STARTS_PER_CONNECTION = 1;
export const MCP_BRIDGE_MAX_PENDING_STARTS = 3;

export type McpBridgePendingKind = "start" | "send" | "control";

function busy(message: string): never {
  throw new McpBridgeRequestError(mcpBridgeError("busy", message));
}

export class McpBridgePendingLimit {
  private readonly pending = new Map<number, number>();

  async run<T>(kind: McpBridgePendingKind, connectionId: number, work: () => Promise<T>): Promise<T> {
    const mine = this.pending.get(connectionId) ?? 0;
    if (mine >= MCP_BRIDGE_MAX_PENDING_STARTS_PER_CONNECTION) {
      busy(
        kind === "start"
          ? "A task start from this connection is already waiting for the user in Orvlet. Wait for its answer first."
          : "A request from this connection is already waiting for the user in Orvlet. Wait for its answer first.",
      );
    }
    let total = 0;
    for (const count of this.pending.values()) total += count;
    if (total >= MCP_BRIDGE_MAX_PENDING_STARTS) {
      busy(
        kind === "start"
          ? `Too many task starts are waiting for the user in Orvlet (at most ${MCP_BRIDGE_MAX_PENDING_STARTS}). Try again after they are answered.`
          : `Too many requests are waiting for the user in Orvlet (at most ${MCP_BRIDGE_MAX_PENDING_STARTS}). Try again after they are answered.`,
      );
    }
    this.pending.set(connectionId, mine + 1);
    try {
      return await work();
    } finally {
      const left = (this.pending.get(connectionId) ?? 1) - 1;
      if (left > 0) this.pending.set(connectionId, left);
      else this.pending.delete(connectionId);
    }
  }
}
