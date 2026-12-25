// ============================================================
// Workflow Run Settings Popover
// ============================================================
// The Configure button on the run card and the Configure button on the detail page's summary-line model section open the same popover: two fields.
// Apply is a one-shot modification via the `amendWorkflowRunSettings` command.
//
// Multiple trigger points open this popover. Forms and model list subscriptions are loaded only while open.

import { useCallback, useMemo, useRef, useState, type RefObject } from "react";
import { completeNewModelSelection } from "@orvlet/provider";
import { ORVLET_AGENT_PROVIDER } from "@orvlet/shared";
import type { CommandAck, WorkflowRunState } from "@orvlet/shared/orvlet-protocol-v4";
import { Button } from "@/components/ui/button.js";
import { Popover, PopoverAnchor, PopoverContent, PopoverTitle } from "@/components/ui/popover.js";
import { Spinner } from "@/components/ui/spinner.js";
import { useModelSelectionView } from "@/hooks/useModelSelectionView.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { buildRegistryModelSelectGroups } from "@/lib/modelSelectionGroups.js";
import { resolveModelThoughtOption } from "@/lib/modelThoughtOption.js";
import { encodeCustomModelValue } from "@/lib/orvletCustomModelValue.js";
import { parseModelPickerValue } from "@/lib/orvletSessionProjection.js";
import { logger } from "@/logger.js";
import { formatProviderModelLabel } from "@/v4/composer/modelTriggerDisplay.js";
import { describeWorkflowSubagentModel } from "./subagent-model-label.js";
import {
  WorkflowRunSettingsBoundField,
  WorkflowRunSettingsModelField,
} from "./WorkflowRunSettingsFields.js";
import {
  describeWorkflowRunSettingsRejection,
  initialWorkflowRunSettingsDraft,
  workflowRunSettingsCeiling,
  workflowRunSettingsChange,
  workflowRunSettingsConsequenceId,
  workflowRunSettingsModelCanonical,
  workflowRunSettingsRejectionDetail,
  workflowRunSettingsRejectionMessageId,
  type WorkflowRunSettingsChange,
  type WorkflowRunSettingsDraft,
  type WorkflowRunSettingsRejection,
} from "./workflowRunSettings.js";

/** The value of "Session Model" in the menu is: encodeCustomModelValue falls outside the value range, so it will not collide with a real model. */
const SESSION_MODEL_VALUE = "workflow-settings:session-model";

/** The host supplies all the layers: the fields affected by the model list, the session model, and the moment the command is given. */
export interface WorkflowRunSettingsHost {
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
  /** Matches the current model (the first whose name the trigger uses); when absent, the first only writes "Session model". */
  sessionModel?: { providerId: string; modelId: string };
  /** Sends `amendWorkflowRunSettings` (the host workId and session) and returns an ACK. */
  apply: (change: WorkflowRunSettingsChange) => Promise<CommandAck>;
}

/** The two keys of the run after acceptance (ACK.result). */
export interface WorkflowRunSettingsAccepted {
  runId: string;
  toolCallId: string;
}

/** Toggle behavior with trigger points: clicking the same trigger point again closes it; clicking another closes the previous one and reopens it at the new point. */
export function useWorkflowRunSettingsPopoverState() {
  const anchorRef = useRef<HTMLElement | null>(null);
  const [open, setOpen] = useState(false);
  const toggleFrom = useCallback(
    (element: HTMLElement) => {
      if (open && anchorRef.current === element) {
        setOpen(false);
        return;
      }
      anchorRef.current = element;
      setOpen(true);
    },
    [open],
  );
  return { anchorRef, open, setOpen, toggleFrom };
}

export function WorkflowRunSettingsPopover({
  anchorRef,
  host,
  onAccepted,
  onOpenChange,
  open,
  run,
}: {
  anchorRef: RefObject<HTMLElement | null>;
  host: WorkflowRunSettingsHost;
  onAccepted?: (accepted: WorkflowRunSettingsAccepted) => void;
  onOpenChange: (open: boolean) => void;
  open: boolean;
  run: WorkflowRunState;
}) {
  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverAnchor virtualRef={anchorRef as RefObject<HTMLElement>} />
      <PopoverContent
        align="end"
        className="gap-2.5"
        data-testid="workflow-run-settings-popover"
        // The popover renders through a portal, but React events still bubble along the component tree: without stopping propagation, the popover's clicks would also trigger the card.
        // Clicking the card selects it (the whole card is a toggle switch); pressing Enter in the input field also counts as selecting the card.
        onClick={(event) => event.stopPropagation()}
        onKeyDown={(event) => {
          if (event.key === "Enter" || event.key === " ") event.stopPropagation();
        }}
        // The trigger that opens it does not count as "outside" itself: otherwise it would be closed first and then reopened by that same click.
        onInteractOutside={(event) => {
          const target = event.target;
          if (target instanceof Node && anchorRef.current?.contains(target)) event.preventDefault();
        }}
      >
        <WorkflowRunSettingsForm
          host={host}
          onClose={() => onOpenChange(false)}
          run={run}
          {...(onAccepted === undefined ? {} : { onAccepted })}
        />
      </PopoverContent>
    </Popover>
  );
}

function WorkflowRunSettingsForm({
  host,
  onAccepted,
  onClose,
  run,
}: {
  host: WorkflowRunSettingsHost;
  onAccepted?: (accepted: WorkflowRunSettingsAccepted) => void;
  onClose: () => void;
  run: WorkflowRunState;
}) {
  const { intl } = useOrvletIntl();
  const format = useCallback(
    (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values),
    [intl],
  );
  const modelRead = useModelSelectionView(
    host.workspacePath,
    host.remoteSessionId,
    host.workspaceIdentity,
  );
  const view = modelRead.state.status === "ready" ? modelRead.state.view : null;
  const groups = useMemo(
    () =>
      view === null
        ? []
        : buildRegistryModelSelectGroups(ORVLET_AGENT_PROVIDER, view),
    [format, view],
  );
  const providerName = useCallback(
    (providerId: string) =>
      view?.providers.find((provider) => provider.providerId === providerId)?.providerName ??
      undefined,
    [view],
  );

  // The starting point is set at the moment of opening: run The state changes when the ball layer is open, and the user should not pull the form that is changing back.
  const [initial] = useState(() => initialWorkflowRunSettingsDraft(run));
  const [draft, setDraft] = useState<WorkflowRunSettingsDraft>(initial);
  const [pending, setPending] = useState(false);
  const [rejection, setRejection] = useState<WorkflowRunSettingsRejection | undefined>(undefined);
  const ceiling = workflowRunSettingsCeiling(run);
  const change = workflowRunSettingsChange(initial, draft, ceiling);
  const updateDraft = (next: WorkflowRunSettingsDraft) => {
    setDraft(next);
    setRejection(undefined);
  };

  const sessionModelName =
    host.sessionModel === undefined
      ? format("chat.toolCall.workflow.run.settings.model.sessionFallback")
      : formatProviderModelLabel(
          providerName(host.sessionModel.providerId),
          host.sessionModel.modelId,
        );
  const sessionBadge = format("chat.toolCall.workflow.run.settings.model.session");
  // Both fields are a string, so this is only when the text is actually changed; the model selector is the memo The component.
  const sessionModelItem = useMemo(
    () => ({
      key: "workflow-settings:session-model",
      value: SESSION_MODEL_VALUE,
      name: sessionModelName,
      badgeLabel: sessionBadge,
    }),
    [sessionModelName, sessionBadge],
  );
  const draftModel = draft.model;
  const modelValue =
    draftModel.kind === "session"
      ? SESSION_MODEL_VALUE
      : encodeCustomModelValue(draftModel.providerId, draftModel.modelId);
  const listed = groups.some((group) => group.items.some((item) => item.value === modelValue));
  // The list is read, but this model is not found: it has been deleted or
  // disabled. Apply the user changes one — it will only allow it to agent
  // back to
  // model_unavailable (the failure where the tool says "the model is not available" is reported before the drop).
  const unavailable = draftModel.kind === "model" && view !== null && groups.length > 0 && !listed;
  const canonical = workflowRunSettingsModelCanonical(draftModel);
  const triggerLabel =
    draftModel.kind === "session" || canonical === undefined
      ? sessionModelName
      : describeWorkflowSubagentModel(canonical, {
          formatMessage: intl.formatMessage.bind(intl),
          providerName,
        }).name;
  const thoughtOption =
    draftModel.kind === "model" && view !== null && !unavailable
      ? resolveModelThoughtOption({
          modelSelectionView: view,
          providerId: draftModel.providerId,
          modelId: draftModel.modelId,
          ...(draftModel.level === undefined ? {} : { currentValue: draftModel.level }),
        })
      : null;

  const handleModelChange = (value: string) => {
    if (value === SESSION_MODEL_VALUE) {
      updateDraft({ ...draft, model: { kind: "session" } });
      return;
    }
    const picked = parseModelPickerValue(value);
    const same =
      draftModel.kind === "model" &&
      draftModel.providerId === picked.providerId &&
      draftModel.modelId === picked.modelId;
    // Change the model is to take it in the default think archive in the register (the same rule as the set-up page agent); the same model retains the current archive.
    const level = same
      ? draftModel.level
      : view === null
        ? undefined
        : completeNewModelSelection(view, picked)?.options?.reasoningLevel;
    updateDraft({
      ...draft,
      model: {
        kind: "model",
        providerId: picked.providerId,
        modelId: picked.modelId,
        ...(level === undefined ? {} : { level }),
      },
    });
  };

  const handleApply = () => {
    if (change === undefined) return;
    setPending(true);
    setRejection(undefined);
    host.apply(change).then(
      (ack) => {
        const next = describeWorkflowRunSettingsRejection(ack);
        if (next !== undefined) {
          logger.warn("[workflow-run] Adjustment is rejected", {
            reasonCode: ack.reasonCode,
            runId: run.runId,
            status: ack.status,
          });
          setRejection(next);
          setPending(false);
          return;
        }
        const result = ack.result;
        if (result?.type === "amendWorkflowRunSettings") {
          onAccepted?.({ runId: result.runId, toolCallId: result.toolCallId });
        }
        onClose();
      },
      (error: unknown) => {
        logger.warn("[workflow-run] Adjust the setup command failed", { runId: run.runId, error: String(error) });
        setRejection({
          reason: "generic",
          code: error instanceof Error ? error.message : String(error),
        });
        setPending(false);
      },
    );
  };

  const rejectionDetail =
    rejection === undefined ? undefined : workflowRunSettingsRejectionDetail(rejection);
  return (
    <>
      <PopoverTitle>{format("chat.toolCall.workflow.run.settings.title")}</PopoverTitle>
      <WorkflowRunSettingsModelField
        disabled={pending || view === null}
        groups={groups}
        leadingItem={sessionModelItem}
        noCatalog={view !== null && groups.length === 0}
        onLevelChange={(level) => {
          if (draftModel.kind !== "model" || level === draftModel.level) return;
          updateDraft({ ...draft, model: { ...draftModel, level } });
        }}
        onValueChange={handleModelChange}
        thoughtOption={thoughtOption}
        triggerLabel={triggerLabel}
        value={modelValue}
        {...(draftModel.kind === "session"
          ? { badge: { text: sessionBadge, tone: "subtle" as const } }
          : unavailable
            ? {
                badge: {
                  text: format("chat.toolCall.workflow.run.settings.model.unavailable"),
                  tone: "warning" as const,
                },
              }
            : {})}
      />
      <WorkflowRunSettingsBoundField
        bound={draft.bound}
        ceiling={ceiling}
        disabled={pending}
        onChange={(bound) => updateDraft({ ...draft, bound })}
      />
      <p
        className="text-ui-sm text-foreground-subtle"
        data-testid="workflow-run-settings-consequence"
      >
        {format(workflowRunSettingsConsequenceId(run.status))}
      </p>
      {rejection === undefined ? null : (
        <div
          className="text-ui-xs text-warning"
          data-testid="workflow-run-settings-rejection"
          role="status"
        >
          <span>
            {format(workflowRunSettingsRejectionMessageId(rejection), {
              code: rejection.code,
              message: rejection.message ?? rejection.code,
            })}
          </span>
          {rejectionDetail === undefined ? null : (
            <pre className="mt-1 max-h-24 overflow-auto whitespace-pre-wrap font-mono text-ui-xs text-foreground-subtle">
              {rejectionDetail}
            </pre>
          )}
        </div>
      )}
      <div className="flex justify-end">
        <Button
          data-testid="workflow-run-settings-apply"
          disabled={change === undefined || pending || unavailable}
          onClick={handleApply}
          size="default"
          type="button"
          variant="default"
        >
          {pending ? <Spinner className="size-3.5" /> : null}
          {format(
            pending
              ? "chat.toolCall.workflow.run.settings.applying"
              : "chat.toolCall.workflow.run.settings.apply",
          )}
        </Button>
      </div>
    </>
  );
}
