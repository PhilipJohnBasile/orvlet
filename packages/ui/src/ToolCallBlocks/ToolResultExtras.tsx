import { ShellCommandDiffs } from "./ShellCommandDiffs.js";
import { ExtensionResultDisplay } from "./ExtensionResultDisplay.js";
import { useMemo } from "react";
import { ShieldAlertIcon } from "lucide-react";
import { parsePromptInjectionNote } from "@orvlet/shared/prompt-injection";
import { ControlHintTooltip } from "@/ControlHintTooltip.js";
import type { CodeViewerSource } from "@/lib/codeViewer.js";
import type { TaskChatToolCallTreeNode } from "@/lib/toolCallTree.js";
import type { Theme } from "@/useTheme.js";
import { toolOutputText, VisualizeDataAction } from "@/visualization/VisualizeDataAction.js";

// Tools whose output is never data to chart (writes, plans, questions, workflow control).
/**
 * The structured display of a finished tool call. Live and restored rows carry it beside the text
 * (`raw.display`, `raw.result`/`metadata`/`rawOutput.display`) while `output` is often plain text, so
 * look in the same places as the tool renderers (`readToolResultDisplay`).
 */
function displayHolder(toolCall: TaskChatToolCallTreeNode["toolCall"]): { display?: unknown } {
  const record = (value: unknown) => (value && typeof value === "object" ? (value as Record<string, unknown>) : undefined);
  const raw = record((toolCall as { raw?: unknown }).raw);
  const candidates = [record(toolCall.output)?.display, raw?.display, record(raw?.result)?.display, record(raw?.metadata)?.display, record(raw?.rawOutput)?.display];
  return { display: candidates.find((candidate) => candidate !== undefined) };
}

const NO_VISUALIZE = /^(?:Write|Edit|MultiEdit|ApplyPatch|NotebookEdit|CreateDocument|TodoWrite|TodoRead|AskUserQuestion|ExitPlanMode|EnterPlanMode|Agent|Task|Skill|MarkChapter|CreateWorkflow|AmendWorkflow)$/;

/**
 * Under a finished tool row: the prompt-injection warning badge (specs/prompt-injection-warnings.md)
 * and "Visualize" for tabular data (specs/inline-visualization.md).
 */
export function ToolResultExtras({
  toolCall,
  theme,
  onOpenCodeViewer,
}: {
  toolCall: TaskChatToolCallTreeNode["toolCall"];
  theme?: Theme;
  onOpenCodeViewer?: (source: CodeViewerSource) => void;
}) {
  const finished = toolCall.status === "completed";
  const text = useMemo(() => (finished ? toolOutputText(toolCall.output) : null), [finished, toolCall.output]);
  const note = useMemo(() => (text ? parsePromptInjectionNote(text) : null), [text]);
  const toolName = toolCall.toolName ?? toolCall.kind ?? "";
  const holder = displayHolder(toolCall);
  const extensionDisplay = finished ? <ExtensionResultDisplay output={holder} {...(theme ? { theme } : {})} /> : null;
  if (!text) {
    return toolName === "Bash" ? (
      <ShellCommandDiffs
        output={holder}
        toolCallId={toolCall.toolId}
        onOpenCodeViewer={onOpenCodeViewer}
      />
    ) : extensionDisplay;
  }
  const dataText = note ? note.text : text;
  const canVisualize = !NO_VISUALIZE.test(toolName) && toolCall.kind !== "changesGroup";
  return (
    <>
      {extensionDisplay}
      {toolName === "Bash" ? (
        <ShellCommandDiffs
          output={holder}
          toolCallId={toolCall.toolId}
          onOpenCodeViewer={onOpenCodeViewer}
        />
      ) : null}
      {note ? (
        <div className="pb-1 pl-6">
          <ControlHintTooltip
            title={`Orvlet's local check flagged this result: ${note.signals.join("; ") || "possible prompt injection"}. The model was told to treat it as data.`}
            side="top"
          >
            <span
              className="inline-flex items-center gap-1 rounded-md bg-warning/10 px-1.5 py-0.5 text-ui-xs text-warning"
              data-testid="prompt-injection-warning"
              role="status"
            >
              <ShieldAlertIcon className="size-3" />
              Possible prompt injection
            </span>
          </ControlHintTooltip>
        </div>
      ) : null}
      {canVisualize ? <VisualizeDataAction className="pb-1 pl-6" text={dataText} theme={theme} /> : null}
    </>
  );
}
