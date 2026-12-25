// Row 3494 (specs/sessionpane-decomposition-row3494.md): JSX section split.
// The AI-suggestion chip rendered above the composer, extracted verbatim.
// Pure render helper: no hooks, all state stays in SessionPane.
import type { CommandAck, CommandType } from "@orvlet/shared/orvlet-protocol-v4";
import type { OrvletTaskAiUsage } from "@orvlet/shared";
import { toast } from "@/components/ui/toast.js";
import { AiSuggestionChip } from "@/task-cost/AiSuggestionChip.js";

export interface SessionPaneAiSuggestionNodeProps {
  readonly suggestion: OrvletTaskAiUsage["suggestion"] | undefined;
  readonly sessionId: string | null;
  readonly dispatchConfigCas: (
    type: CommandType,
    payload: Record<string, unknown>,
    options?: { initialBaseRevision?: number; targetSessionId?: string },
  ) => Promise<CommandAck | null>;
  readonly switchTaskAgent: (externalAgent: { id: string; worktree: boolean } | null) => Promise<void>;
  readonly dispatchCommand: (
    type: CommandType,
    payload: Record<string, unknown>,
    targetSessionId: string | null,
  ) => Promise<CommandAck>;
  readonly setAiSuggestionHidden: (hidden: boolean) => void;
}

export function SessionPaneAiSuggestionNode(props: SessionPaneAiSuggestionNodeProps) {
  return (
    <AiSuggestionChip
      suggestion={props.suggestion}
      onSwitch={(suggestion) => {
        const { aiId = "", title = "" } = suggestion;
        // A local model of the library switches the built-in agent's model; any other AI is an agent switch.
        const done = suggestion.providerId && suggestion.modelId
          ? Promise.resolve(props.dispatchConfigCas("switchModelConfig", { provider: suggestion.providerId, model: suggestion.modelId, thought: "" })).then((ack) => {
              if (ack && ack.status !== "accepted" && ack.status !== "noop") throw new Error(ack.reasonCode ?? "switchModelConfig rejected");
            })
          : props.switchTaskAgent(aiId === "orvlet" ? null : { id: aiId, worktree: false });
        void done
          .then(() => toast(`${title} carries out this task from the next message.`))
          .catch((error: unknown) => toast(error instanceof Error ? error.message : String(error), { variant: "warning" }));
      }}
      onTurnOff={() => {
        if (!props.sessionId) return;
        props.setAiSuggestionHidden(true);
        void props.dispatchCommand("setTaskAiSuggestions", { enabled: false }, props.sessionId)
          .then(() => toast("Suggestions are off for this task. Turn them on again in the task's cost view."))
          .catch((error: unknown) => toast(error instanceof Error ? error.message : String(error), { variant: "warning" }));
      }}
    />
  );
}
