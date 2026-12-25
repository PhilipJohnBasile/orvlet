// ============================================================
// Set two rounds of text
// ============================================================
// One "configuration" leaves a record on two sides: in the rewrite run, one line above the card "Adjusted settings · Sub-agent change" X · Most of N one
// Run in parallel with the detail page: read the same data from the popover under "You Adjusted Settings", from → to 2, and `amend` the data.
// The wording rules are written only once here + injected formatMessage / providerName, and subagent-model-label uses the same rules.

import type { WorkflowSettingsAmendMeta } from "@orvlet/shared/orvlet-protocol-v4";
import {
  describeWorkflowSubagentModel,
  type WorkflowSubagentModelDeps,
} from "./subagent-model-label.js";

/** Model display name: only the name (the archived part is left to the tooltip), and the model section on the run card uses the same wording. */
function modelName(canonical: string, deps: WorkflowSubagentModelDeps): string {
  return describeWorkflowSubagentModel(canonical, deps).name;
}

/**
 * Repeat the lines (excluding the start of "Adjusted Settings" and the end time): only the changed settings are present, the model is before and the upper limit is after.
 * A missing `to`, or one not below the roof, is read as "restore the upper limit to the local default".
 */
export function workflowSettingsChangeSegments(
  amend: WorkflowSettingsAmendMeta,
  deps: WorkflowSubagentModelDeps,
): string[] {
  const { formatMessage } = deps;
  const segments: string[] = [];
  if (amend.subagentModel !== undefined) {
    const to = amend.subagentModel.to;
    segments.push(
      to === undefined
        ? formatMessage({ id: "chat.toolCall.workflow.settingsChange.modelSession" })
        : formatMessage(
            { id: "chat.toolCall.workflow.settingsChange.model" },
            { model: modelName(to, deps) },
          ),
    );
  }
  if (amend.maxConcurrency !== undefined) {
    const to = amend.maxConcurrency.to;
    const atCeiling = to === undefined || (amend.ceiling !== undefined && to >= amend.ceiling);
    segments.push(
      atCeiling
        ? formatMessage({ id: "chat.toolCall.workflow.settingsChange.limitCeiling" })
        : formatMessage({ id: "chat.toolCall.workflow.settingsChange.limit" }, { n: to }),
    );
  }
  return segments;
}

export interface WorkflowSettingsProvenanceRow {
  key: "model" | "limit";
  label: string;
  /** "{from} → {to}". */
  value: string;
}

/**
 * In the detail popover from → to, an absent end is written as the default: the model is written as "Session Model", and the upper limit is written on the machine (known).
 * The ceiling comes with the numbers, 13 (the airline limit) → 4").
 */
export function workflowSettingsProvenanceRows(
  amend: WorkflowSettingsAmendMeta,
  deps: WorkflowSubagentModelDeps,
): WorkflowSettingsProvenanceRow[] {
  const { formatMessage } = deps;
  const rows: WorkflowSettingsProvenanceRow[] = [];
  if (amend.subagentModel !== undefined) {
    const end = (canonical: string | undefined) =>
      canonical === undefined
        ? formatMessage({ id: "chat.workflowLaunch.settings.sessionModel" })
        : modelName(canonical, deps);
    rows.push({
      key: "model",
      label: formatMessage({ id: "chat.workflowLaunch.settings.model" }),
      value: `${end(amend.subagentModel.from)} → ${end(amend.subagentModel.to)}`,
    });
  }
  if (amend.maxConcurrency !== undefined) {
    const ceiling = amend.ceiling;
    const end = (bound: number | undefined) =>
      bound !== undefined && (ceiling === undefined || bound < ceiling)
        ? String(bound)
        : ceiling === undefined
          ? formatMessage({ id: "chat.workflowLaunch.settings.machineLimit" })
          : formatMessage({ id: "chat.workflowLaunch.settings.machineLimitValue" }, { n: ceiling });
    rows.push({
      key: "limit",
      label: formatMessage({ id: "chat.workflowLaunch.settings.limit" }),
      value: `${end(amend.maxConcurrency.from)} → ${end(amend.maxConcurrency.to)}`,
    });
  }
  return rows;
}
