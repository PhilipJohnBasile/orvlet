// Send now (Join) for an in-flight MCP call (specs/queued-prompts.md, "Send now: Interrupt or
// Join"; ledger row 1661). The call runs on its own abort controller that follows the turn's abort
// until the Join signal fires; then it stops following the turn, the runtime's MCP background
// registry adopts it as task `mcp_…`, and the tool returns at once. The tool executor's background
// tracker then waits for it and delivers its result as the usual task notification.
import type { ToolExecutionContext } from "../tool/types.js";

export interface McpBackgroundLaunchOutput {
  content: Array<{ type: "text"; text: string }>;
  status: "backgrounded";
  backgroundTaskId: string;
}

export interface McpJoin {
  /** The signal the MCP call runs with. */
  signal: AbortSignal;
  /** The call's result, or the background launch result when Join moved it first. */
  settle<R, O>(
    call: Promise<R>,
    finish: (result: R) => Promise<O>,
    description: string,
    resultText: (output: O) => string,
  ): Promise<O | McpBackgroundLaunchOutput>;
}

/** An MCP call running longer than this moves to the background by itself (ledger row 1794). */
export const DEFAULT_MCP_AUTO_BACKGROUND_MS = 120_000;

/** The configured threshold: absent means the default, 0 (or less) turns the automatic move off. */
export function resolveMcpAutoBackgroundMs(value: number | undefined): number | undefined {
  if (value === undefined) return DEFAULT_MCP_AUTO_BACKGROUND_MS;
  if (!Number.isFinite(value) || value <= 0) return undefined;
  return Math.floor(value);
}

export function prepareMcpJoin(
  context: Pick<ToolExecutionContext, "abortSignal" | "backgroundSignal" | "mcpBackgroundCalls" | "mcpAutoBackgroundMs">,
): McpJoin {
  const controller = new AbortController();
  // Direct handler callers (tests, tool probes) may pass a context without the turn's signal.
  const turnSignal = context.abortSignal as AbortSignal | undefined;
  let detached = false;
  const followTurnAbort = () => {
    if (!detached) controller.abort(turnSignal?.reason);
  };
  if (turnSignal?.aborted) followTurnAbort();
  else turnSignal?.addEventListener("abort", followTurnAbort, { once: true });
  const startedAt = new Date();
  return {
    signal: controller.signal,
    async settle(call, finish, description, resultText) {
      try {
        const moveSignal = context.backgroundSignal;
        const calls = context.mcpBackgroundCalls;
        const autoMs = calls ? resolveMcpAutoBackgroundMs(context.mcpAutoBackgroundMs) : undefined;
        if ((!moveSignal && autoMs === undefined) || !calls) return await finish(await call);
        const outcome = await raceBackgroundMove(call, moveSignal, autoMs);
        if (outcome.kind === "settled") return await finish(outcome.result);
        detached = true;
        turnSignal?.removeEventListener("abort", followTurnAbort);
        const taskId = `mcp_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
        calls.adopt({
          taskId,
          description,
          startedAt,
          controller,
          call: call.then(async (result) => {
            const output = await finish(result);
            const isError = typeof output === "object" && output !== null && (output as { isError?: unknown }).isError === true;
            return { text: resultText(output), isError };
          }),
        });
        return {
          content: [
            {
              type: "text",
              text:
                (outcome.reason === "timeout"
                  ? `The MCP call ${description} ran longer than ${Math.round((autoMs ?? 0) / 1000)} seconds, so it was moved to the background; it keeps running as background task ${taskId}. `
                  : `The MCP call ${description} was moved to the background by the user's Send now (Join); it keeps running as background task ${taskId}. `) +
                "Its result arrives later as a task notification; do not call it again.",
            },
          ],
          status: "backgrounded",
          backgroundTaskId: taskId,
        };
      } finally {
        if (!detached) turnSignal?.removeEventListener("abort", followTurnAbort);
      }
    },
  };
}

/** Whether the call settles first, Send now (Join) moves it to the background, or the threshold passes. */
async function raceBackgroundMove<T>(
  call: Promise<T>,
  moveSignal: AbortSignal | undefined,
  autoMs: number | undefined,
): Promise<{ kind: "settled"; result: T } | { kind: "moved"; reason: "join" | "timeout" }> {
  if (moveSignal?.aborted) return { kind: "moved", reason: "join" };
  let onMove: (() => void) | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const moved = new Promise<{ kind: "moved"; reason: "join" | "timeout" }>((resolve) => {
    if (moveSignal) {
      onMove = () => resolve({ kind: "moved", reason: "join" });
      moveSignal.addEventListener("abort", onMove, { once: true });
    }
    if (autoMs !== undefined) timer = setTimeout(() => resolve({ kind: "moved", reason: "timeout" }), autoMs);
  });
  try {
    return await Promise.race([call.then((result) => ({ kind: "settled" as const, result })), moved]);
  } finally {
    if (onMove) moveSignal?.removeEventListener("abort", onMove);
    if (timer) clearTimeout(timer);
  }
}
