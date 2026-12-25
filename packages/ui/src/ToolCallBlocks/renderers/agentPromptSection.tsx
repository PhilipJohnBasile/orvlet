import { MessageResponse } from "@/components/ai-elements/message.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import type { ToolCallBlockRenderContext } from "../shared.js";
import { formatAgentMessage } from "./agentHelpers.js";

export function AgentPromptSection({
  prompt,
  workspacePath,
  theme,
  codePreviewSettings,
  onOpenCodeViewer,
  onOpenFileLink,
  onOpenBrowserUrl,
}: {
  prompt: string;
  workspacePath: string;
  theme?: ToolCallBlockRenderContext["theme"];
  codePreviewSettings?: ToolCallBlockRenderContext["codePreviewSettings"];
  onOpenCodeViewer?: ToolCallBlockRenderContext["onOpenCodeViewer"];
  onOpenFileLink?: ToolCallBlockRenderContext["onOpenFileLink"];
  onOpenBrowserUrl?: ToolCallBlockRenderContext["onOpenBrowserUrl"];
}) {
  const { intl } = useOrvletIntl();
  const promptLabel = formatAgentMessage(intl, "chat.toolCall.agent.prompt", "Prompt");

  return (
    <section className="space-y-2">
      <div className="rounded-lg border border-border flex flex-col">
        <div className="flex min-w-0 items-center p-3">
          <h4 className="min-w-0 text-ui-base font-medium text-foreground-subtlest">
            {promptLabel}
          </h4>
        </div>
        <div className="overflow-auto max-h-50" data-markdown-table-sticky-scrollbar="disabled">
          {/* Agent prompt It may contain code blocks or long commands, and the phone’s narrow screen only opens to the rotating will delete the horizontal content.*/}
          <MessageResponse
            className="px-3 py-2 min-w-0 break-words text-ui-base [&>*:first-child]:mt-0 [&>*:last-child]:mb-0"
            workspacePath={workspacePath}
            theme={theme}
            codePreviewSettings={codePreviewSettings}
            onOpenCodeViewer={onOpenCodeViewer}
            onOpenFileLink={onOpenFileLink}
            onOpenExternalUrl={onOpenBrowserUrl}
          >
            {prompt}
          </MessageResponse>
        </div>
      </div>
    </section>
  );
}
