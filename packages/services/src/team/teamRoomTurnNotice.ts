// When a bot's turn ends without the bot publishing to the room (specs/bot-rooms.md, "Replies
// reach the room"): a failed turn gets one line with the reason; a finished turn's own final reply
// is posted to the room as that bot (it is the bot's words, written by its own session), so a bot
// that answered without TeamChannel — common with local models — still answers in the room.
import type { IOrvletTaskService } from "../session/orvletTaskService.js";

const REASON_CLIP = 160;

export type UnansweredTurn = { kind: "line"; text: string } | { kind: "reply"; body: string };

export async function unansweredTurn(input: {
  tasks: Pick<IOrvletTaskService, "getTaskSnapshot">;
  taskId: string;
  workspacePath: string;
  workspaceIdentity?: string;
  memberName: string;
  terminal?: { outcome: string; error?: string };
}): Promise<UnansweredTurn> {
  const { tasks, taskId, memberName, terminal } = input;
  const snapshot = await tasks
    .getTaskSnapshot({ taskId, workspacePath: input.workspacePath, ...(input.workspaceIdentity ? { workspaceIdentity: input.workspaceIdentity } : {}) })
    .catch(() => null);
  if (terminal?.outcome === "failed") {
    // The adapter may not have the error text yet; the task's own last error is the fallback.
    const reason = terminal.error?.trim() || snapshot?.meta?.lastError?.message?.trim();
    return { kind: "line", text: reason ? `${memberName} hit an error and did not answer: ${reason.slice(0, REASON_CLIP)}` : `${memberName} hit an error and did not answer.` };
  }
  const reply = [...(snapshot?.messages ?? [])].reverse().find((message) => message.role === "assistant" && message.content.trim())?.content.trim();
  return reply ? { kind: "reply", body: reply } : { kind: "line", text: `${memberName} finished without saying anything.` };
}
