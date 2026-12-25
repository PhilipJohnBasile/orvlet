// Replacements for the task-service surfaces the real timeline imports (as the existing timeline tests do).
// Both targets use these; the real ConversationTimeline, virtualizer and MessageResponse stay.
import React, { Profiler } from "react";
import { MessageResponse } from "@/components/ai-elements/message.js";
import { HtmlWidgetScopeContext } from "@/visualization/HtmlWidgetBlock.js";
import { profilerSink, rowRenderLog } from "./sink.js";

const none = () => null;
export const ChapterRail = none;
export const ConversationTurnNavigator = none;
export const ConversationPendingGuideList = none;
export const ConversationSelectionTooltip = none;
export const ConversationToolOutputRecording = none;
export const TaskWalkthroughCard = none;
export const CitationCheckCard = none;
export const TurnBrief = none;
export const ConversationTurnSources = none;
export const ConversationTurnPastTasks = none;

export const resolveAssistantCopyText = (unit: { assistantTextRows: Array<{ text: string }> }) =>
  unit.assistantTextRows.map((row) => row.text).join("\n");

export function ConversationTurnRow({ row }: { row: { kind: string; text?: string; state?: string } }) {
  if (row.kind !== "assistantText") return null;
  rowRenderLog.push((row as { rowId?: number }).rowId ?? -1);
  return (
    <Profiler id="TurnRow" onRender={profilerSink.onRender}>
      <HtmlWidgetScopeContext.Provider value={{ workspaceKey: "perf:/project", taskId: "task", responseKey: "answer" }}>
        <Profiler id="MessageResponse" onRender={profilerSink.onRender}>
          <MessageResponse streaming={row.state === "streaming"}>{row.text ?? ""}</MessageResponse>
        </Profiler>
      </HtmlWidgetScopeContext.Provider>
    </Profiler>
  );
}

/** Module path (relative to packages/ui/src) -> the named exports that replace it. */
export const STUBBED_MODULES: Record<string, Record<string, unknown>> = {
  "v4/ChapterRail": { ChapterRail },
  "v4/ConversationTurnNavigator": { ConversationTurnNavigator },
  "v4/ConversationPendingGuideList": { ConversationPendingGuideList },
  "v4/ConversationSelectionTooltip": { ConversationSelectionTooltip },
  "v4/ConversationToolOutputRecording": { ConversationToolOutputRecording },
  "walkthrough/TaskWalkthroughCard": { TaskWalkthroughCard },
  "citation-check/CitationCheckCard": { CitationCheckCard },
  "v4/TurnBrief": { TurnBrief },
  "v4/ConversationTurnSources": { ConversationTurnSources },
  "v4/ConversationTurnPastTasks": { ConversationTurnPastTasks },
  "v4/ConversationTurnRow": { ConversationTurnRow, resolveAssistantCopyText },
};
