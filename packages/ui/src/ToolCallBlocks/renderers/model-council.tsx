import { MessagesSquareIcon } from "lucide-react";
import { COUNCIL_PRESETS } from "@orvlet/shared/model-comparisons";
import { conveneCouncilDisplaySchema } from "@orvlet/shared/orvlet-protocol";
import { requestOpenCouncilSession } from "@/council/councilNavigation.js";
import { Badge } from "@/components/ui/badge.js";
import { Button } from "@/components/ui/button.js";
import { ToolLayout } from "@/ToolCallBlocks/ToolLayout.js";
import type { ToolCallBlockRenderContext } from "@/ToolCallBlocks/shared.js";

const COUNCIL_ICON = <MessagesSquareIcon className="size-4 shrink-0 text-foreground-subtle" />;

export function ConveneCouncilToolCallBlock(context: ToolCallBlockRenderContext) {
  const { toolCall } = context.toolCallNode;
  const raw = toolCall.raw as { display?: unknown } | undefined;
  const display = conveneCouncilDisplaySchema.safeParse(raw?.display);
  const result = display.success ? display.data.result : undefined;
  const session = result?.ok ? result : undefined;
  const verdict = session?.verdict;
  const failure = result?.ok === false ? result.message
    : verdict?.status === "error" ? verdict.error ?? "The chair could not finish the verdict."
    : toolCall.status === "failed" ? context.errorText ?? "The Council could not complete."
    : undefined;
  const cancelled = result?.ok === false && result.code === "cancelled";
  const summary = session
    ? `${session.protocol === "cross-lab-5x5" ? "5×5 Cross-Lab" : COUNCIL_PRESETS[session.preset].label} · ${session.delegateModels.length} delegates · Chair ${session.chairModel}${session.decisionId ? ` · ${session.decisionId}` : ""}`
    : undefined;
  return (
    <ToolLayout
      toolId={toolCall.toolId}
      icon={COUNCIL_ICON}
      showIcon={context.showIcon !== false}
      canToggle={context.canToggle ?? true}
      forceOpen={context.forceOpen ?? false}
      kindLabel={context.isRunning ? "Convening Council" : "Model Council"}
      sourceLabel={context.sourceLabel}
      primaryText={session?.title || undefined}
      secondaryText={summary}
      summaryContentSeparator=" · "
      statusLabel={cancelled ? "Cancelled" : failure ? "Failed" : context.statusLabel}
      statusTooltip={failure}
      showFailureStatus={Boolean(failure)}
      isRunning={context.isRunning}
      renderContent={() => (
        <div className="space-y-2 text-ui-base">
          {failure && <p className="whitespace-pre-wrap break-words text-foreground-subtle">{failure}</p>}
          {verdict?.recommendation && (
            <div>
              <p className="font-medium">Recommendation</p>
              <p className="whitespace-pre-wrap break-words">{verdict.recommendation}</p>
            </div>
          )}
          {verdict?.consensus && (
            <div>
              <p className="font-medium">Consensus</p>
              <p className="whitespace-pre-wrap break-words">{verdict.consensus}</p>
            </div>
          )}
          {verdict?.scores?.length ? (
            <ul className="space-y-1 text-ui-sm text-foreground-subtle">
              {verdict.scores.map(({ model, score }) => (
                <li key={model} className="break-words">{model} · {score}/10</li>
              ))}
            </ul>
          ) : null}
          {session?.decisionId && (
            <Badge variant="outline" className="font-mono tabular-nums">
              Decision {session.decisionId}
              {session.effectiveVotes !== undefined ? ` · Effective votes ${session.effectiveVotes.toFixed(1)}` : ""}
            </Badge>
          )}
          {session?.motionTallies?.length ? (
            <ul className="space-y-1 text-ui-sm text-foreground-subtle">
              {session.motionTallies.map((tally) => (
                <li key={tally.motionId} className="break-words">
                  <span className="font-mono">{tally.motionId}</span> · {tally.title} — {tally.outcome} (YES {tally.yesCount} / AMEND {tally.amendCount} / NO {tally.noCount})
                </li>
              ))}
            </ul>
          ) : null}
          {session?.barResult && (
            <Badge variant="outline">
              Target {session.barResult.target}/10 {session.barResult.passed ? "met" : "missed"}
            </Badge>
          )}
          {session && (
            <div>
              <Button type="button" size="sm" variant="outline" onClick={() => requestOpenCouncilSession(session.comparisonId)}>
                Open in Council
              </Button>
            </div>
          )}
        </div>
      )}
    />
  );
}
