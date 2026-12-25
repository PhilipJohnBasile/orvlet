import { ChevronRightIcon } from "lucide-react";
import { Fragment, useEffect, useMemo, useState } from "react";
import type { OrvletPermissionRequest } from "@orvlet/shared";
import { CodeBlock } from "@/components/ai-elements/code-block.js";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible.js";
import { cn } from "@/components/lib/utils.js";
import { buildWorkflowTimeline } from "@/components/workflow-timeline/timeline-model.js";
import { workflowPhasesDetail } from "@/components/workflow-timeline/timeline-summary.js";
import { WorkflowCardHeader } from "@/components/workflow-timeline/WorkflowCardChrome.js";
import { WorkflowTimeline } from "@/components/workflow-timeline/WorkflowTimeline.js";
import {
  formatWorkflowArgValue,
  isWorkflowAmendPredecessorLive,
  readWorkflowAmendPredecessor,
  readWorkflowAmendScriptInherited,
  readWorkflowAmendTarget,
  readWorkflowMaxConcurrency,
  readWorkflowName,
  readWorkflowSaved,
  readWorkflowScript,
  readWorkflowSubagentModel,
  type WorkflowSavedSource,
} from "@/ToolCallBlocks/renderers/createWorkflowInput.js";
import {
  describeWorkflowSubagentModel,
  workflowSubagentModelText,
  workflowSubagentModelTooltip,
} from "@/components/workflow-timeline/subagent-model-label.js";
import { useWorkflowSubagentModelProviderName } from "@/hooks/useWorkflowSubagentModelProviderName.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { isAmendWorkflowToolCall } from "@/lib/workflowToolNames.js";

/**
 * Saved Source Label: The script running this time comes from a file in the project, not from the piece of the model currently being written.
 *
 * Intentionally add only one line of actual reference and place it **above** on the timeline: the picture remains the decision-making subject; the source and annotation are "which part is running, what parameters it is carrying".
 * The facts are predetermined, and it is the picture's turn to read them. The label does not express any confidence—Invariant 1: conservatism does not create trust.
 */
function WorkflowSavedSourceBadge({ saved }: { saved: WorkflowSavedSource }) {
  const { intl } = useOrvletIntl();

  const savedLabel = intl.formatMessage({ id: "chat.permission.workflow.saved.badge" });
  const scopeLabel =
    saved.scope === "project"
      ? intl.formatMessage({ id: "chat.permission.workflow.saved.scope.project" })
      : saved.scope;
  const argsLabel = intl.formatMessage({ id: "chat.permission.workflow.saved.args" });
  const argEntries = Object.entries(saved.args);

  return (
    <div
      className="space-y-1.5 rounded-lg border border-border bg-card px-2.5 py-2"
      data-workflow-saved-source="true"
    >
      <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-1">
        <span className="shrink-0 text-ui-sm font-medium text-foreground-subtle">
          {scopeLabel === undefined ? savedLabel : `${savedLabel} · ${scopeLabel}`}
        </span>
        <span
          className="min-w-0 flex-1 truncate font-mono text-ui-sm text-foreground-subtlest"
          data-workflow-saved-name="true"
          title={saved.path ?? saved.name}
        >
          {saved.name}
        </span>
      </div>

      {saved.path === undefined ? null : (
        <p
          className="min-w-0 truncate font-mono text-ui-xs text-foreground-subtlest"
          data-workflow-saved-path="true"
          title={saved.path}
        >
          {saved.path}
        </p>
      )}

      {argEntries.length === 0 ? null : (
        <dl
          className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-2 gap-y-0.5 pt-0.5"
          data-workflow-saved-args="true"
          aria-label={argsLabel}
        >
          {argEntries.map(([key, value]) => (
            <Fragment key={key}>
              <dt className="font-mono text-ui-sm text-foreground-subtlest">{key}</dt>
              <dd className="min-w-0 break-words font-mono text-ui-sm text-foreground-subtle">
                {formatWorkflowArgValue(value)}
              </dd>
            </Fragment>
          ))}
        </dl>
      )}
    </div>
  );
}

/**
 * CreateWorkflow / AmendWorkflow run-confirmation block: header (question
 * + the name on the right side `N phases` — no "compiled" lights, no more
 * digital agents and steps) + lineage (only amendments have been made) +
 * the upper limit (only the users mentioned + saved label + **the timeline**
 * + the scripts. Deny / Refine / Run still by PermissionDialog.
 *
 * The amend confirmation modal prompts whether to adjust the workflow, detailing which predecessor run is being modified.
 *
 * The permissions block is usually forbidden to fold (see PermissionDialog getPermissionBlockInteraction note); timeline and name
 * It is a key element of decision-making and is not foldable, and the script is an audit detail layer.
 */
export function WorkflowPermissionBlock({
  request,
  workspacePath,
}: {
  request: OrvletPermissionRequest;
  /** The list of workshops ( PermissionDialog Only to use it provider id Change to provider The name. */
  workspacePath?: string;
}) {
  const { intl } = useOrvletIntl();

  // v4 ask of raw It is the tool ( product-projection of detail: payload.input),
  // Sharing with chat cards create-workflow.tsx The rules of reading, to avoid two places on the same entry each of their own analysis.
  const scriptText = readWorkflowScript(request.raw);
  const workflowName = readWorkflowName(request.raw);
  const saved = readWorkflowSaved(request.raw);
  // Modified by the instrument name ( kind / title is v4 ask the name of the tool; lineage Only for amendments.
  const amend = isAmendWorkflowToolCall(request);
  const amendTarget = amend ? readWorkflowAmendTarget(request.raw) : undefined;
  const predecessor = amend ? readWorkflowAmendPredecessor(request.raw) : undefined;
  // This modified script along the front drive:
  // The scripts in it are filled by the CLI — the scripts and scripts that
  // will be running, lineage: the word "screenplay does not change."
  const scriptInherited = amend && readWorkflowAmendScriptInherited(request.raw);
  // The upper limit: Create and Amend The same
  // Concurrency limit is displayed for user approval.
  // has passed resolveInput of clamp, This number on the window is the limit that will enter into effect.
  const maxConcurrency = readWorkflowMaxConcurrency(request.raw);
  // Subagent model override requires explicit user confirmation.
  // This is a standard line, so this is on the window id The main agent is not affected, the document therefore only says sub-agent.
  const subagentModel = readWorkflowSubagentModel(request.raw);
  // The rules only enter tooltip: The screen says the model name (think the intensity if necessary), and the string rules are the same as the model menu.
  const subagentModelProviderName = useWorkflowSubagentModelProviderName(workspacePath);
  const describedSubagentModel = useMemo(
    () =>
      subagentModel === undefined
        ? undefined
        : describeWorkflowSubagentModel(subagentModel, {
            formatMessage: intl.formatMessage.bind(intl),
            ...(subagentModelProviderName === undefined
              ? {}
              : { providerName: subagentModelProviderName }),
          }),
    [intl, subagentModel, subagentModelProviderName],
  );

  // One time in the script ask / files.* No) is not worth a empty track; and the chat card is the same.
  const display = request.display?.kind === "create_workflow" ? request.display : null;
  const causalityGraph =
    display?.causalityGraph !== undefined && display.causalityGraph.steps.length > 0
      ? display.causalityGraph
      : undefined;
  const hasGraph = causalityGraph !== undefined;
  const model = useMemo(
    () =>
      causalityGraph === undefined ? undefined : buildWorkflowTimeline(causalityGraph, undefined),
    [causalityGraph],
  );

  // There is a graphic time script default collection; zero step Screenshots are not graphically visible, the code is the only content, defaultly opened.
  const [scriptOpen, setScriptOpen] = useState(!hasGraph);

  // PermissionDialog The same component instance will be repeated through the request (only requestId Restoration of the internal state,
  // After changing the request, you must return to the default overlap mode, otherwise the last launch will disappear to the next workflow.
  useEffect(() => {
    setScriptOpen(!hasGraph);
  }, [hasGraph, request.requestId]);

  const fallbackName = intl.formatMessage({ id: "chat.toolCall.workflow.fallbackName" });
  const title = intl.formatMessage({
    id: amend ? "chat.permission.workflow.amend.title" : "chat.permission.workflow.title",
  });
  const amendsLabel = intl.formatMessage({ id: "chat.permission.workflow.amends" });
  const stillRunningLabel = intl.formatMessage({ id: "chat.permission.workflow.amends.running" });
  const scriptUnchangedLabel = intl.formatMessage({
    id: "chat.permission.workflow.amends.scriptUnchanged",
  });
  const scriptToggleLabel = intl.formatMessage({
    id: scriptOpen ? "chat.permission.workflow.hideScript" : "chat.permission.workflow.showScript",
  });
  const detail =
    model === undefined
      ? undefined
      : workflowPhasesDetail(intl.formatMessage.bind(intl), model, causalityGraph);

  return (
    <div className="space-y-3" data-workflow-permission-block="true">
      {/* Keep the approval question and workflow name above the timeline. */}
      <WorkflowCardHeader
        detail={detail}
        expanded
        kind={title}
        name={workflowName ?? fallbackName}
      />

      {/* Identify the predecessor run and make clear when approval will stop a live run. */}
      {amendTarget === undefined ? null : (
        <div
          className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5"
          data-workflow-amends="true"
          {...(isWorkflowAmendPredecessorLive(predecessor)
            ? { "data-workflow-amends-live": "true" }
            : {})}
          {...(scriptInherited ? { "data-workflow-amends-script-inherited": "true" } : {})}
        >
          <span className="shrink-0 text-ui-xs text-foreground-subtlest">{amendsLabel}</span>
          <span
            className="min-w-0 truncate font-mono text-ui-xs text-foreground-subtlest"
            title={amendTarget}
          >
            {amendTarget}
          </span>
          {scriptInherited ? (
            <span className="shrink-0 text-ui-xs text-foreground-subtlest">
              · {scriptUnchangedLabel}
            </span>
          ) : null}
          {isWorkflowAmendPredecessorLive(predecessor) ? (
            <span className="shrink-0 text-ui-xs text-warning">· {stillRunningLabel}</span>
          ) : null}
        </div>
      )}

      {/* Combined upper limit: the model only writes this field when the
          user opens the request, so it is present **the user's conditions** —
          and lineage will not leave a place in absentia. */}
      {maxConcurrency === undefined ? null : (
        <p
          className="min-w-0 text-ui-xs text-foreground-subtlest"
          data-testid="workflow-permission-max-concurrency"
        >
          {intl.formatMessage(
            { id: "chat.permission.workflow.maxConcurrency" },
            { count: String(maxConcurrency) },
          )}
        </p>
      )}

      {/* Show the requested subagent model alongside the concurrency limit so the user can approve both. */}
      {describedSubagentModel === undefined ? null : (
        <p
          className="min-w-0 text-ui-xs text-foreground-subtlest"
          data-testid="workflow-permission-subagent-model"
          title={workflowSubagentModelTooltip(
            intl.formatMessage.bind(intl),
            describedSubagentModel,
          )}
        >
          {intl.formatMessage(
            { id: "chat.permission.workflow.subagentModel" },
            {
              model: workflowSubagentModelText(
                intl.formatMessage.bind(intl),
                describedSubagentModel,
              ),
            },
          )}
        </p>
      )}

      {saved ? <WorkflowSavedSourceBadge saved={saved} /> : null}

      {model === undefined ? null : <WorkflowTimeline className="py-1" model={model} />}

      {scriptText ? (
        <Collapsible open={scriptOpen} onOpenChange={setScriptOpen}>
          <CollapsibleTrigger className="flex min-w-0 items-center gap-1 rounded-md py-0.5 text-left text-ui-xs font-medium text-foreground-subtlest transition-colors hover:text-foreground-subtle">
            <ChevronRightIcon
              className={cn("size-3.5 shrink-0 transition-transform", scriptOpen && "rotate-90")}
            />
            <span className="min-w-0 truncate">{scriptToggleLabel}</span>
          </CollapsibleTrigger>
          <CollapsibleContent className="pt-1.5">
            {/* High limit can be rolled: Long scripts no longer support the confirmation window. */}
            <div className="max-h-72 overflow-auto" data-testid="workflow-script-scroll">
              <CodeBlock
                code={scriptText}
                language="typescript"
                renderMermaid={false}
                showLineNumbers
              />
            </div>
          </CollapsibleContent>
        </Collapsible>
      ) : null}
    </div>
  );
}
