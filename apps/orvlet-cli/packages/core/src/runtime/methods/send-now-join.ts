// Send now in Join mode (specs/queued-prompts.md, "Send now: Interrupt or Join"; ledger row 1661).
// Instead of stopping the running turn, its in-flight work continues in the background: a running
// Bash command that may run in the background is moved there (the same background lifecycle as a
// command that reaches its deadline), an in-flight MCP call continues as a `local_mcp` background
// task (src/mcp/index.ts, tool/mcp-background-calls.ts), and a foreground subagent is backgrounded
// like the Agent panel's Background action. Each keeps its owner, lease and task id; its result arrives later as
// the existing background-task notification. The message then joins the running turn as a guide.
// Approvals, stale-run defenses and Cancel are unchanged: nothing here answers or skips a prompt.
import { isTerminalRuntimeTask } from "../../runtime-task/registry.js";
import type { AgentRuntimeInternal } from "../internal.js";
import type { SendNowJoinResult } from "../runtime-method-types.js";
export type { SendNowJoinResult } from "../runtime-method-types.js";

/** The signal tool calls of this turn receive; a Join aborts it and later calls get a fresh one. */
export function getSendNowJoinSignal(this: AgentRuntimeInternal): AbortSignal {
  this.sendNowJoinController ??= new AbortController();
  return this.sendNowJoinController.signal;
}

export function moveRunningWorkToBackground(this: AgentRuntimeInternal): SendNowJoinResult {
  const controller = this.sendNowJoinController;
  // Calls that start after the Join run in the foreground as usual.
  this.sendNowJoinController = new AbortController();
  controller?.abort(new Error("Send now (Join) moved running work to the background"));
  const agents: string[] = [];
  for (const [id, task] of Object.entries(this.runtimeTaskRegistry.all())) {
    if (task.taskType !== undefined && task.taskType !== "local_agent") continue;
    if (task.isBackgrounded || isTerminalRuntimeTask(task)) continue;
    if (this.runtimeTaskRegistry.requestBackground(id)) agents.push(id);
  }
  this.logger?.info("Send now (Join) moved running work to the background", {
    agentCount: agents.length,
    event: "turn.send_now_join.backgrounded",
    module: "core.runtime",
    sessionId: this.sessionId,
    shellsSignalled: controller !== undefined,
  });
  return { agents, shellsSignalled: controller !== undefined };
}
