import { TurnBriefPolicyError } from "./state.js";
import { modelVisibleMessages } from "../../session-context/private-messages.js";
import { selectActiveConversationBranch, type MessageWithParts, type ModelSelection } from "@orvlet/contracts";
import { TURN_BRIEF_INPUT_LIMIT, TURN_BRIEF_TEXT_LIMIT } from "@orvlet/shared/turn-briefs";
import type { AgentRuntimeInternal } from "../internal.js";

export interface BriefInput {
  startMessageId: string;
  endMessageId: string;
  turnId: string;
  selection: ModelSelection;
  modelSource: "recorded" | "task";
  prompt: string;
  inputTruncated: boolean;
  interrupted?: boolean;
}

/** Only visible text and tool outcome metadata cross this boundary, never raw tool data. */
export function buildBriefInput(messages: readonly MessageWithParts[], fallback?: ModelSelection, useTaskModel = false, interrupted = false): BriefInput {
  const first = messages[0];
  const last = messages.at(-1);
  if (!first || !last || last.info.role !== "assistant") throw new TurnBriefPolicyError("This turn has no recorded assistant output.");
  const recorded = [...messages].reverse().find((message) => message.info.role === "assistant" && message.info.providerId && message.info.modelId);
  const selection = !useTaskModel && recorded?.info.role === "assistant"
    ? { providerId: recorded.info.providerId!, modelId: recorded.info.modelId! }
    : fallback;
  if (!selection) throw new TurnBriefPolicyError("This turn has no available model selection.");
  let userText = "";
  let assistantText = "";
  let inputTruncated = false;
  const outcomes = new Map<string, number>();
  for (const message of messages) {
    if ((message.info.role === "user" && message.info.visibility === "model-only") || message.info.semantics?.uiVisibility === "hidden") continue;
    if (message.info.role === "assistant" && message.info.summary) continue;
    for (const part of message.parts) {
      if (part.type === "text" && !part.ignored && !part.synthetic) {
        if (message.info.role === "user") {
          const added = `${part.text}\n`;
          if (userText.length + added.length > 2_000) inputTruncated = true;
          userText = (userText + added).slice(0, 2_000);
        } else {
          const added = `${part.text}\n`;
          if (assistantText.length + added.length > 8_000) inputTruncated = true;
          // Retain the terminal outcome even when the request or earlier work is very long.
          assistantText = (assistantText + added).slice(-8_000);
        }
      }
      if (part.type === "tool") {
        const key = `${part.tool.slice(0, 50)}: ${part.state.status}`;
        if (outcomes.has(key) || outcomes.size < 20) outcomes.set(key, (outcomes.get(key) ?? 0) + 1);
        else inputTruncated = true;
      }
    }
  }
  let tools = [...outcomes].map(([name, count]) => `Tool ${name} (${count})`).join("\n");
  if (tools.length > 1_500) { tools = tools.slice(0, 1_500); inputTruncated = true; }
  const outcome = last.info.error || interrupted ? "The turn ended with an error or interruption." : "Recorded assistant output follows; do not infer unrecorded verification.";
  const text = `${outcome}\nUser request:\n${userText}\nAssistant output (latest retained):\n${assistantText}\nTool outcome counts:\n${tools}`.slice(0, TURN_BRIEF_INPUT_LIMIT);
  if (!userText.trim() && !assistantText.trim() && !tools.trim()) throw new TurnBriefPolicyError("This turn has no visible content to summarize.");
  return {
    startMessageId: String(first.info.id),
    endMessageId: String(last.info.id),
    turnId: String(last.info.anchor?.turnId ?? first.info.anchor?.turnId ?? first.info.id),
    selection,
    modelSource: !useTaskModel && recorded ? "recorded" : "task",
    prompt: text,
    inputTruncated,
    interrupted,
  };
}

export async function readBriefInput(runtime: AgentRuntimeInternal, messageIds: readonly string[], modelSource: "recorded" | "task" = "recorded", interrupted = false): Promise<BriefInput> {
  const store = runtime.sessionStore;
  if (!store) throw new TurnBriefPolicyError("Turn briefs require task history storage.");
  const [session, all] = await Promise.all([store.getSession(runtime.sessionId), store.messages({ sessionID: runtime.sessionId })]);
  // Private `!!` messages and shell rows never reach the brief model.
  const messages = modelVisibleMessages(
    selectActiveConversationBranch(all, {
      branchCutAfterMessageId: session?.revert?.branchCutAfterMessageID,
      rewindCreatedMessageId: session?.revert?.createdMessageID,
      rewindKeptMessageIds: session?.revert?.keptMessageIDs,
      rewindTargetMessageId: session?.revert?.targetMessageID,
    }),
  );
  const wanted = new Set(messageIds);
  const indices = messages.flatMap((message, index) => wanted.has(String(message.info.id)) ? [index] : []);
  if (indices.length !== wanted.size || indices.length === 0) throw new TurnBriefPolicyError("The turn is no longer on the active branch.");
  let start = indices[0]!;
  const end = indices.at(-1)!;
  // A projection can have no visible row for a model-only turn's initiating user message.
  const boundary = messages[end]!;
  const ordered = boundary.info.anchor?.orderedMessageIds;
  if (ordered?.length) {
    const anchoredStart = messages.findIndex((message) => message.info.id === ordered[0]);
    if (anchoredStart >= 0 && anchoredStart <= start) start = anchoredStart;
  }
  while (start > 0 && messages[start]!.info.role !== "user") start -= 1;
  const last = messages[end]!;
  if (last.info.role !== "assistant" || (!last.info.time.completed && !last.info.error && !last.info.finish && !interrupted)) {
    throw new TurnBriefPolicyError("This turn has not finished.");
  }
  return buildBriefInput(messages.slice(start, end + 1), modelSource === "task" ? runtime.getSessionModelSelection() : undefined, modelSource === "task", interrupted);
}

export function validateBriefText(text: string, finishReason: string, toolCount = 0): string {
  const value = text.trim();
  if (toolCount || !["stop", "end_turn", "eos", "stop_sequence"].includes(finishReason)) {
    throw new TurnBriefPolicyError("The brief did not finish normally. Retry explicitly.");
  }
  if (!value || value.length > TURN_BRIEF_TEXT_LIMIT || /[\r\n]/u.test(value)) {
    throw new TurnBriefPolicyError("The model did not return one short line. Retry explicitly.");
  }
  return value;
}
