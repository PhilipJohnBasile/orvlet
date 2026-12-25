// Timeline notices of model routing and review loops (specs/model-routing-and-review-loops.md):
// a step routed to another model, a model's refusal with "Retry with another model", and a review's
// outcome. The summaries are written by the runtime in English.
import type { ReactNode } from "react";
import { useMemo } from "react";
import type { ModelSelectionView } from "@orvlet/services";
import { formatModelDisplayName } from "@orvlet/shared";
import { formatCostUsd } from "@orvlet/shared/model-cost";
import { buildSaferFollowUps, explainSafetyBlock } from "@orvlet/shared/safety-block-followups";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu.js";
import { advisorChoiceValue, advisorModelGroups } from "@/v4/composer/V4ComposerAdvisorPicker.js";

type Intl = { formatMessage: (descriptor: { id: string }, values?: Record<string, string>) => string };

export type TaskRoutingMarker =
  | {
      type: "modelRouted";
      fromProvider: string;
      fromModel: string;
      toProvider: string;
      toModel: string;
      rule: "lead" | "planner" | "editor" | "refusal" | "confidence" | "adaptive" | "predictive" | "difficulty" | "finished_work";
      /** Predictive routes: display lines copied from the stored decision receipt (row 1595). */
      explanation?: string[];
    }
  | { type: "modelRefused"; provider: string; model: string }
  | {
      type: "reviewLoop";
      kind: "advisor" | "self_critique" | "tool_call" | "routing" | "confidence" | "loop" | "design";
      outcome: "ok" | "concern" | "blocked" | "failed" | "skipped";
      summary: string;
      provider?: string;
      model?: string;
      round?: number;
      toolName?: string;
      costUsd?: number;
    };

function RetryWithModelMenu({
  refusedProvider,
  refusedModel,
  modelSelectionView,
  label,
  onRetry,
}: {
  refusedProvider: string;
  refusedModel: string;
  modelSelectionView: ModelSelectionView | null | undefined;
  label: string;
  onRetry: (choice: { providerId: string; modelId: string }) => void;
}) {
  const groups = useMemo(
    () =>
      advisorModelGroups(modelSelectionView)
        .map((group) => ({
          ...group,
          models: group.models.filter((model) => !(model.providerId === refusedProvider && model.modelId === refusedModel)),
        }))
        .filter((group) => group.models.length > 0),
    [modelSelectionView, refusedModel, refusedProvider],
  );
  if (groups.length === 0) return null;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          className="underline underline-offset-4 hover:text-[var(--color-foreground)]"
          data-testid="model-refused-retry"
        >
          {label}
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="max-h-[50vh] w-64 overflow-y-auto">
        {groups.map((group, index) => (
          <div key={group.providerId}>
            {index > 0 ? <DropdownMenuSeparator /> : null}
            <DropdownMenuLabel className="text-ui-sm text-foreground-subtle">{group.label}</DropdownMenuLabel>
            {group.models.map((model) => (
              <DropdownMenuItem
                key={advisorChoiceValue(model)}
                data-testid={`model-refused-retry-${model.providerId}-${model.modelId}`}
                onSelect={() => onRetry(model)}
              >
                {formatModelDisplayName(model.modelId)}
              </DropdownMenuItem>
            ))}
          </div>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** The label of a routing or review notice, or null for other markers. */
export function taskRoutingMarkerLabel(
  marker: TaskRoutingMarker,
  options: {
    intl: Intl;
    modelLabel: (provider: string, model: string) => string;
    modelSelectionView: ModelSelectionView | null | undefined;
    onRetryWithModel?: (choice: { providerId: string; modelId: string }) => void;
    /** The user's refused request, quoted in the safer follow-ups (row 2417). */
    refusedRequest?: string;
    /** Sends a safer follow-up prompt as the next message; absent when the task is read-only. */
    onSendSaferFollowUp?: (prompt: string) => void;
    /** Show the plain-words explanation and the safer follow-ups under the notice. */
    explainSafetyBlock?: boolean;
  },
): ReactNode {
  const { intl, modelLabel } = options;
  if (marker.type === "modelRouted") {
    const text = intl.formatMessage(
      { id: `chat.modelRouted.${marker.rule}` },
      { model: modelLabel(marker.toProvider, marker.toModel), from: modelLabel(marker.fromProvider, marker.fromModel) },
    );
    if (!marker.explanation?.length) return text;
    return (
      <span className="inline-flex flex-col gap-1">
        <span>{text}</span>
        <details data-testid="model-routed-explanation" className="text-ui-sm">
          <summary className="cursor-pointer underline underline-offset-4 hover:text-[var(--color-foreground)]">
            {intl.formatMessage({ id: "chat.modelRouted.why" })}
          </summary>
          <ul className="mt-1 flex flex-col gap-0.5">
            {/* Each line is unique: a header, then candidates numbered by rank. */}
            {marker.explanation.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        </details>
      </span>
    );
  }
  if (marker.type === "modelRefused") {
    const notice = intl.formatMessage({ id: "chat.modelRefused.notice" }, { model: modelLabel(marker.provider, marker.model) });
    if (!options.onRetryWithModel && !options.explainSafetyBlock) return notice;
    const explanation = options.explainSafetyBlock ? explainSafetyBlock(modelLabel(marker.provider, marker.model)) : null;
    const followUps = explanation ? buildSaferFollowUps(options.refusedRequest) : [];
    return (
      <>
        <span>{notice}</span>
        {options.onRetryWithModel ? (
          <>
            <span aria-hidden="true"> · </span>
            <RetryWithModelMenu
              refusedProvider={marker.provider}
              refusedModel={marker.model}
              modelSelectionView={options.modelSelectionView}
              label={intl.formatMessage({ id: "chat.modelRefused.retry" })}
              onRetry={options.onRetryWithModel}
            />
          </>
        ) : null}
        {explanation ? (
          <span data-testid="model-refused-explanation" className="mt-1 flex flex-col gap-1 text-ui-sm">
            <span>{explanation.summary}</span>
            <span>{explanation.guidance}</span>
            {options.onSendSaferFollowUp ? (
              <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
                <span>{intl.formatMessage({ id: "chat.modelRefused.saferHeading" })}</span>
                {followUps.map((followUp) => (
                  <button
                    key={followUp.id}
                    type="button"
                    title={followUp.prompt}
                    className="underline underline-offset-4 hover:text-[var(--color-foreground)]"
                    data-testid={`model-refused-followup-${followUp.id}`}
                    onClick={() => options.onSendSaferFollowUp?.(followUp.prompt)}
                  >
                    {followUp.label}
                  </button>
                ))}
              </span>
            ) : null}
          </span>
        ) : null}
      </>
    );
  }
  const id =
    marker.outcome === "failed" || marker.outcome === "skipped"
      ? `chat.reviewLoop.${marker.outcome}`
      : `chat.reviewLoop.${marker.kind}.${marker.outcome}`;
  const text = intl.formatMessage(
    { id },
    { summary: marker.summary, round: String(marker.round ?? 1), tool: marker.toolName ?? "" },
  );
  const cost = marker.costUsd !== undefined ? formatCostUsd(marker.costUsd) : null;
  return cost ? `${text} · ${cost}` : text;
}
