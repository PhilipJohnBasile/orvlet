import { RotateCcw, Workflow } from "lucide-react";
import { useCallback, useMemo } from "react";
import { cn } from "@/components/lib/utils.js";
import {
  RUN_STATUS_DOT,
  RUN_STATUS_TEXT,
} from "@/components/workflow-graph/run-status-presentation.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { ToolSnapshotFieldNotice } from "@/ToolCallBlocks/ToolSnapshotFieldNotice.js";
import { readToolResultDisplay } from "@/ToolCallBlocks/toolResultDisplay.js";
import { ToolLayout } from "../ToolLayout.js";
import { WorkflowRunCompactCard } from "./workflow-run-compact-card.js";
import type { ToolCallBlockRenderContext } from "../shared.js";

/** The completed run card icon is the same as CreateWorkflow's (for international consistency); the overlay state keeps RotateCcw to mean "restoration". */
const RESUME_WORKFLOW_RUN_TOOL_ICON = (
  <Workflow className="size-4 shrink-0 text-foreground-subtle" />
);
const RESUME_WORKFLOW_RUN_FALLBACK_ICON = (
  <RotateCcw className="size-4 shrink-0 text-foreground-subtle" />
);

/** When nothing is displayed, the plain-text panel height matches get-workflow-run's output panel level. */
const FALLBACK_OUTPUT_MAX_HEIGHT_CLASS = "max-h-60";

/**
 * The ResumeWorkflowRun chat card.
 *
 * Two cases:
 * - **run is connected** (the host's display.runId maps to the workflowRuns item, the `workflowRunCardJoin`
 *   byRunId table) → reuses the CreateWorkflow compact clickable card (`WorkflowRunCompactCard`), with the label
 *   "The workflow instance has been restored"; the status dot text/steps are driven in real time; clicking the whole card opens the sidebar to view the run—tab identity
 *   by runId key, same tab as the original create card.
 * - **not connected** (missing old session / failed run / project not ready → ToolLayout fallback card:
 *   runId (mono) + the status dot behind it (run status dictionary "running" archive) + localized continuation
 *   explanation; when there is no display, a plain-text panel, never a raw JSON dump.
 */
export function ResumeWorkflowRunToolCallBlock(context: ToolCallBlockRenderContext) {
  const { intl } = useOrvletIntl();
  const { toolCall } = context.toolCallNode;

  const display = readToolResultDisplay(toolCall.raw);
  const runDisplay = display?.kind === "resume_workflow_run" ? display : undefined;

  const kindLabel = intl.formatMessage({
    id: context.isRunning
      ? "chat.toolCall.workflow.resumeRun.resuming"
      : "chat.toolCall.workflow.resumeRun.label",
  });
  const backgroundLabel = intl.formatMessage({
    id: "chat.toolCall.workflow.resumeRun.inBackground",
  });
  const hintLabel = intl.formatMessage({ id: "chat.toolCall.workflow.resumeRun.hint" });

  const snapshotNotice = (
    <ToolSnapshotFieldNotice
      refs={toolCall.snapshotRefs ?? []}
      onLoadFullToolCallFields={
        context.onLoadFullToolCallFields
          ? () => context.onLoadFullToolCallFields?.(toolCall.toolId)
          : undefined
      }
    />
  );

  const onOpenWorkflowRun = context.onOpenWorkflowRun;

  // — run card (and card) shares a component with CreateWorkflow; see that component's header comment —
  if (context.workflowRun !== undefined) {
    const runStatusLabel = intl.formatMessage({
      id: `chat.toolCall.workflow.run.status.${context.workflowRun.status}`,
    });
    const runStepsLabel = intl.formatMessage(
      { id: "chat.toolCall.workflow.card.steps" },
      { done: context.workflowRun.nodesSettled, total: context.workflowRun.nodesTotal },
    );
    return (
      <WorkflowRunCompactCard
        ariaLabel={kindLabel}
        icon={RESUME_WORKFLOW_RUN_TOOL_ICON}
        labelText={kindLabel}
        primaryText={runDisplay?.runId ?? context.workflowRun.runId}
        workflowRun={context.workflowRun}
        statusLabel={runStatusLabel}
        stepsLabel={runStepsLabel}
        onOpen={onOpenWorkflowRun !== undefined ? () => onOpenWorkflowRun({}) : undefined}
        showIcon={context.showIcon !== false}
      >
        {snapshotNotice}
      </WorkflowRunCompactCard>
    );
  }

  // — the overlap: ToolLayout + the state word + start the explanation —
  const runId = runDisplay?.runId;

  const primaryText = useMemo(
    () =>
      runId === undefined ? undefined : (
        <span className="min-w-0 truncate font-mono text-foreground-subtlest" title={runId}>
          {runId}
        </span>
      ),
    [runId],
  );

  // The state word is always next to the circular point: the state is never expressed only by color or animation ( DESIGN.md Accessibility of the rules).
  // display Building only on successful output, the path to failure goes showFailureStatus + The text panel.
  const statusLabel = useMemo(
    () =>
      runDisplay === undefined ? undefined : (
        <span className="flex shrink-0 items-center gap-1.5">
          <span
            aria-hidden="true"
            className={cn("size-1.5 rounded-full", RUN_STATUS_DOT.running)}
          />
          <span className={cn("text-ui-sm", RUN_STATUS_TEXT.running)}>{backgroundLabel}</span>
        </span>
      ),
    [backgroundLabel, runDisplay],
  );

  const renderContent = useCallback(() => {
    if (runDisplay === undefined) {
      // none display ♪ Old session / failure path: formatModelContent The text projections also contain limit information, directly to the
      // Panel, not to do JSON dump.
      const fallbackText =
        typeof toolCall.output === "string" && toolCall.output.trim().length > 0
          ? toolCall.output
          : undefined;
      if (fallbackText === undefined) return null;
      return (
        <pre
          className={`${FALLBACK_OUTPUT_MAX_HEIGHT_CLASS} mb-2 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-border bg-panel px-4 py-3 font-mono text-ui-base text-foreground-subtle`}
        >
          {fallbackText}
        </pre>
      );
    }
    return (
      <p className="mb-2 rounded-lg border border-border bg-panel px-4 py-3 text-ui-sm leading-5 text-foreground-subtle">
        {hintLabel}
      </p>
    );
  }, [hintLabel, runDisplay, toolCall.output]);

  const hasDetails =
    runDisplay !== undefined ||
    (typeof toolCall.output === "string" && toolCall.output.trim().length > 0);

  return (
    <>
      <ToolLayout
        toolId={toolCall.toolId}
        icon={RESUME_WORKFLOW_RUN_FALLBACK_ICON}
        showIcon={context.showIcon !== false}
        canToggle={hasDetails && (context.canToggle ?? true)}
        forceOpen={hasDetails && (context.forceOpen ?? false)}
        kindLabel={context.kindLabelOverride ?? kindLabel}
        sourceLabel={context.sourceLabel}
        primaryText={primaryText}
        secondaryText={undefined}
        statusLabel={statusLabel}
        showStatusLabel={statusLabel !== undefined}
        statusTooltip={context.errorText}
        showFailureStatus={toolCall.status === "failed"}
        isRunning={context.isRunning}
        title={toolCall.title}
        renderContent={hasDetails ? renderContent : undefined}
      />
      {snapshotNotice}
    </>
  );
}
