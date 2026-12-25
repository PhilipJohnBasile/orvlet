// A Skill tool call shown as a collapsed skill card (specs/change-review.md, row 2183): the
// skill's name and description plus an Open skill file action, never the skill body. A failed or
// cancelled call keeps the ordinary tool row, so the reason stays visible.
import { memo, useMemo } from "react";
import { Loader2Icon, SparklesIcon } from "lucide-react";
import type { ToolCallRow } from "@orvlet/shared/orvlet-protocol-v4";
import { Button } from "@/components/ui/button.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { parseSkillToolInfo } from "@/lib/skillToolOutput.js";
import type { ConversationRowRenderContext } from "./conversationRowContext.js";

export function isSkillToolRow(row: ToolCallRow): boolean {
  return row.toolName === "Skill" && row.status !== "error" && row.status !== "cancelled";
}

export const SkillToolRow = memo(function SkillToolRow({
  row,
  context,
}: {
  row: ToolCallRow;
  context: ConversationRowRenderContext;
}) {
  const { intl } = useOrvletIntl();
  const info = useMemo(() => parseSkillToolInfo(row.input, row.output?.text), [row.input, row.output?.text]);
  const loading = row.status === "inputStreaming" || row.status === "running" || row.status === "pendingApproval";
  return (
    <div
      data-testid="skill-tool-row"
      data-tool-call-id={row.toolCallId}
      className="flex w-full min-w-0 items-start gap-2 rounded-lg border border-border bg-card px-3 py-2 text-ui-base"
    >
      {loading ? (
        <Loader2Icon className="mt-0.5 size-4 shrink-0 animate-spin text-foreground-subtle" />
      ) : (
        <SparklesIcon className="mt-0.5 size-4 shrink-0 text-foreground-subtle" />
      )}
      <div className="min-w-0 flex-1">
        <div className="truncate font-medium text-foreground">
          {intl.formatMessage({ id: "skillTool.title" }, { name: info.name || "…" })}
        </div>
        {loading ? (
          <div className="text-foreground-subtle text-ui-sm">
            {intl.formatMessage({ id: "skillTool.loading" })}
          </div>
        ) : info.description ? (
          <div className="line-clamp-2 text-foreground-subtle text-ui-sm">{info.description}</div>
        ) : null}
      </div>
      {info.filePath && context.onOpenFileLink ? (
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="shrink-0"
          data-testid="skill-tool-open-file"
          onClick={() =>
            context.onOpenFileLink?.({
              path: info.filePath!,
              label: "SKILL.md",
              pathKind: "file",
              workspacePath: context.workspacePath,
              ...(context.workspaceIdentity?.trim()
                ? { workspaceIdentity: context.workspaceIdentity.trim() }
                : {}),
              ...(context.workspaceRemoteSessionId
                ? { workspaceRemoteSessionId: context.workspaceRemoteSessionId }
                : {}),
            })
          }
        >
          {intl.formatMessage({ id: "skillTool.openSkillFile" })}
        </Button>
      ) : null}
    </div>
  );
});
