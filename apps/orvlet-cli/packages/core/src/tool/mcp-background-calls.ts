// MCP calls moved to the background by Send now in Join mode (specs/queued-prompts.md, "Send now:
// Interrupt or Join"; ledger row 1661). The call keeps running on the same MCP connection, owned by
// the same task; this registry only holds its promise so the background-task tracker can wait for
// it, the Background tasks pane can show and stop it, and its result arrives later as the usual
// task notification. One registry per agent runtime; nothing here is persisted (a restart loses a
// running call exactly as it loses a running background command).
import type { BackgroundExecutionStatus } from "@orvlet/contracts";

export interface McpBackgroundCallSnapshot {
  taskId: string;
  status: BackgroundExecutionStatus;
  startedAt: Date;
  completedAt?: Date;
  /** "server/tool" of the call. */
  description: string;
  /** The call's result as the model would have read it (already limited). */
  resultText?: string;
  /** The server answered with `isError`, or the call failed. */
  error?: string;
  stdoutTail?: string;
  stdoutBytes?: number;
}

interface McpBackgroundCallEntry {
  snapshot: McpBackgroundCallSnapshot;
  controller: AbortController;
  terminal: Promise<McpBackgroundCallSnapshot>;
}

const TAIL_CHARS = 2_000;

export class McpBackgroundCalls {
  private readonly calls = new Map<string, McpBackgroundCallEntry>();

  has(taskId: string): boolean {
    return this.calls.has(taskId);
  }

  /**
   * Takes over an in-flight call. `call` resolves to the model-visible result text (or rejects);
   * `controller` aborts the call (the Background tasks pane's Stop).
   */
  adopt(input: {
    taskId: string;
    description: string;
    startedAt: Date;
    controller: AbortController;
    call: Promise<{ text: string; isError: boolean }>;
  }): McpBackgroundCallSnapshot {
    const snapshot: McpBackgroundCallSnapshot = {
      taskId: input.taskId,
      status: "running",
      startedAt: input.startedAt,
      description: input.description,
    };
    const entry: McpBackgroundCallEntry = {
      snapshot,
      controller: input.controller,
      terminal: input.call.then(
        ({ text, isError }) =>
          this.settle(input.taskId, {
            status: isError ? "failed" : "completed",
            resultText: text,
            ...(isError ? { error: firstLine(text) || "The MCP server reported an error." } : {}),
          }),
        (error: unknown) =>
          this.settle(input.taskId, {
            status: input.controller.signal.aborted ? "cancelled" : "failed",
            error: error instanceof Error ? error.message : String(error),
          }),
      ),
    };
    this.calls.set(input.taskId, entry);
    return { ...snapshot };
  }

  get(taskId: string): McpBackgroundCallSnapshot | undefined {
    const entry = this.calls.get(taskId);
    return entry ? { ...entry.snapshot } : undefined;
  }

  async waitForTerminal(taskId: string): Promise<McpBackgroundCallSnapshot | undefined> {
    const entry = this.calls.get(taskId);
    return entry ? { ...(await entry.terminal) } : undefined;
  }

  /** Stops a running call; resolves to its terminal snapshot. */
  async cancel(taskId: string): Promise<McpBackgroundCallSnapshot | undefined> {
    const entry = this.calls.get(taskId);
    if (!entry) return undefined;
    if (entry.snapshot.status === "running") {
      entry.controller.abort(new Error("Stopped from Background tasks"));
    }
    return { ...(await entry.terminal) };
  }

  private settle(
    taskId: string,
    patch: Pick<McpBackgroundCallSnapshot, "status"> & Partial<McpBackgroundCallSnapshot>,
  ): McpBackgroundCallSnapshot {
    const entry = this.calls.get(taskId);
    const current = entry?.snapshot ?? {
      taskId,
      status: "running" as const,
      startedAt: new Date(),
      description: "MCP call",
    };
    const text = patch.resultText ?? patch.error ?? "";
    const next: McpBackgroundCallSnapshot = {
      ...current,
      ...patch,
      completedAt: new Date(),
      ...(text ? { stdoutTail: text.slice(-TAIL_CHARS), stdoutBytes: Buffer.byteLength(text) } : {}),
    };
    if (entry) entry.snapshot = next;
    return next;
  }
}

function firstLine(text: string): string {
  return (text.split(/\r?\n/u).find((line) => line.trim()) ?? "").trim().slice(0, 300);
}

const registries = new WeakMap<object, McpBackgroundCalls>();

/** The registry of one agent runtime (created on first use). */
export function mcpBackgroundCallsFor(owner: object): McpBackgroundCalls {
  let registry = registries.get(owner);
  if (!registry) {
    registry = new McpBackgroundCalls();
    registries.set(owner, registry);
  }
  return registry;
}
