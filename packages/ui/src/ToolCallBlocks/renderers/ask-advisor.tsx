import { LightbulbIcon } from "lucide-react";
import { useCallback, useMemo } from "react";
import { formatModelDisplayName } from "@orvlet/shared";
import { formatCostUsd } from "@orvlet/shared/model-cost";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { ToolLayout } from "@/ToolCallBlocks/ToolLayout.js";
import type { ToolCallBlockRenderContext } from "@/ToolCallBlocks/shared.js";

// AskAdvisor (specs/advisor-model.md): the question, the advisor's model, its tokens and cost, and
// the advice when expanded. `—` when the advisor model has no price, never $0.

const ASK_ADVISOR_ICON = <LightbulbIcon className="size-4 shrink-0 text-foreground-subtle" />;

type ToolCall = ToolCallBlockRenderContext["toolCallNode"]["toolCall"];

interface AskAdvisorView {
  status: string;
  advice?: string;
  error?: string;
  model?: { providerId: string; modelId: string };
  usage?: { inputTokens: number; outputTokens: number };
  costUsd?: number;
  /** Already formatted cost when the view was read from the model-facing text. */
  costText?: string;
}

const ADVICE_BLOCK = /<untrusted-web-content tool="AskAdvisor">\n([\s\S]*?)\n<\/untrusted-web-content>/u;
const USAGE_LINE = /Advisor ([^/\s]+)\/(\S+) · ([\d,]+) in, ([\d,]+) out · cost (\S+)/u;

/** The model-facing text of AskAdvisor (the advice block and the usage line), when the row has no JSON. */
export function readAskAdvisorTextView(value: unknown): AskAdvisorView | null {
  if (typeof value !== "string") return null;
  const failed = /^AskAdvisor failed: (.*?)\. Continue without/su.exec(value.trim());
  if (failed) return { status: "failed", error: failed[1] };
  const advice = ADVICE_BLOCK.exec(value)?.[1];
  const usage = USAGE_LINE.exec(value);
  if (!advice && !usage) return null;
  return {
    status: "success",
    ...(advice ? { advice } : {}),
    ...(usage
      ? {
          model: { providerId: usage[1]!, modelId: usage[2]! },
          usage: {
            inputTokens: Number(usage[3]!.replace(/,/gu, "")),
            outputTokens: Number(usage[4]!.replace(/,/gu, "")),
          },
          costText: usage[5]!,
        }
      : {}),
  };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseJsonCandidate(value: unknown): unknown {
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  if (!trimmed.startsWith("{")) return undefined;
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    return undefined;
  }
}

export function readAskAdvisorView(value: unknown): AskAdvisorView | null {
  const record = parseJsonCandidate(value);
  if (!isPlainRecord(record) || typeof record.status !== "string") return null;
  const model = isPlainRecord(record.model) &&
    typeof record.model.providerId === "string" &&
    typeof record.model.modelId === "string"
    ? { providerId: record.model.providerId, modelId: record.model.modelId }
    : undefined;
  const usage = isPlainRecord(record.usage) &&
    typeof record.usage.inputTokens === "number" &&
    typeof record.usage.outputTokens === "number"
    ? { inputTokens: record.usage.inputTokens, outputTokens: record.usage.outputTokens }
    : undefined;
  return {
    status: record.status,
    ...(typeof record.advice === "string" ? { advice: record.advice } : {}),
    ...(typeof record.error === "string" ? { error: record.error } : {}),
    ...(model ? { model } : {}),
    ...(usage ? { usage } : {}),
    ...(typeof record.costUsd === "number" ? { costUsd: record.costUsd } : {}),
  };
}

function readView(toolCall: ToolCall): AskAdvisorView | null {
  const raw = isPlainRecord(toolCall.raw) ? toolCall.raw : null;
  for (const candidate of [toolCall.output, raw?.rawOutput, raw?.output, raw?.result]) {
    const view = readAskAdvisorView(candidate) ?? readAskAdvisorTextView(candidate);
    if (view) return view;
  }
  return null;
}

function readQuestion(toolCall: ToolCall): string | undefined {
  const raw = isPlainRecord(toolCall.raw) ? toolCall.raw : null;
  for (const candidate of [toolCall.input, raw?.rawInput, raw?.input]) {
    const record = parseJsonCandidate(candidate);
    if (isPlainRecord(record) && typeof record.question === "string" && record.question.trim()) {
      return record.question.trim();
    }
  }
  return undefined;
}

export function AskAdvisorToolCallBlock(context: ToolCallBlockRenderContext) {
  const { intl } = useOrvletIntl();
  const { toolCallNode, isRunning, statusLabel, errorText } = context;
  const { toolCall } = toolCallNode;
  const question = readQuestion(toolCall);
  const view = readView(toolCall);
  const failureText =
    toolCall.status === "failed" ? errorText : view && view.status !== "success" ? view.error : undefined;

  const primaryText = useMemo(
    () => (
      <span className="min-w-0 truncate">
        {question ?? intl.formatMessage({ id: "advisor.tool.title" })}
      </span>
    ),
    [intl, question],
  );
  const usageText = view?.model
    ? intl.formatMessage(
        { id: "advisor.tool.usage" },
        {
          model: formatModelDisplayName(view.model.modelId),
          input: (view.usage?.inputTokens ?? 0).toLocaleString("en-US"),
          output: (view.usage?.outputTokens ?? 0).toLocaleString("en-US"),
          cost: view.costText ?? formatCostUsd(view.costUsd),
        },
      )
    : undefined;
  const secondaryText = useMemo(
    () =>
      usageText ? <span className="min-w-0 truncate text-foreground-subtle">{usageText}</span> : undefined,
    [usageText],
  );
  const renderContent = useCallback(
    () => (
      <div className="space-y-2 rounded-xl border border-border bg-panel px-4 py-3" data-testid="ask-advisor-card">
        {failureText ? (
          <p className="text-ui-base text-foreground-subtle">{failureText}</p>
        ) : view?.advice ? (
          <p className="whitespace-pre-wrap break-words text-ui-base text-foreground">{view.advice}</p>
        ) : (
          <p className="text-ui-base text-foreground-subtle">
            {intl.formatMessage({ id: "advisor.tool.noAdvice" })}
          </p>
        )}
        {usageText ? (
          <p className="text-ui-sm text-foreground-subtle" data-testid="ask-advisor-usage">
            {usageText}
          </p>
        ) : null}
      </div>
    ),
    [failureText, intl, usageText, view?.advice],
  );

  return (
    <ToolLayout
      toolId={toolCall.toolId}
      icon={ASK_ADVISOR_ICON}
      showIcon={context.showIcon !== false}
      canToggle={context.canToggle ?? true}
      forceOpen={context.forceOpen ?? false}
      hideSecondaryTextWhenOpen
      kindLabel={intl.formatMessage({ id: isRunning ? "advisor.tool.running" : "advisor.tool.kind" })}
      sourceLabel={context.sourceLabel}
      primaryText={primaryText}
      secondaryText={secondaryText}
      statusLabel={statusLabel}
      statusTooltip={toolCall.status === "failed" ? errorText : undefined}
      showFailureStatus={toolCall.status === "failed"}
      isRunning={isRunning}
      title={toolCall.title}
      renderContent={renderContent}
    />
  );
}
