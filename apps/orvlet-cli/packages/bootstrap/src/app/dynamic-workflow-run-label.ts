// ============================================================
// Workflow run display label (read at creation, never rewritten): dwf_run.name
// ============================================================
//
// Two reasons for the separate module:
//   1. **Two readers share the same chain**. The list (ListWorkflowRuns) and the details (GetWorkflowRun) each compute it once
//      If the chain forks, the symptom is the same run showing different names in two places.
//   2. **Can be tested directly**. The run service drags in AgentRuntime / the engine / the journal, a whole chain of dependencies;
//      A pure function should not pay that price to be tested.

import type { DynamicWorkflowRunSummary } from "@orvlet/contracts";

/**
 * Screenshots are derived from the labels. 80 A line of lists is the length that can be read; derivative values are inspired, and the longer the more it is not like the label.
 */
const DYNAMIC_WORKFLOW_RUN_LABEL_MAX_CHARS = 80;

/**
 * Workflow run display label: `name` → the first uninterrupted passage (trimmed, then first 80 chars) → runId.
 *
 * Do not deliberately perform "smarter" extraction (first note, right title, throwing) agent name: the first one is **honest**
 * ("Screenshots start with this"), and any cleverer piece is a way of putting mistaken labels on other people's scripts.
 *
 * The result is **never written back** to `dwf_run.name`: storing it would solidify a display value into data, and then even
 * "Does this run have a name?" it would no longer answer.
 */
export function resolveDynamicWorkflowRunLabel(input: {
  runId: string;
  name?: string;
  scriptText?: string;
}): Pick<DynamicWorkflowRunSummary, "label" | "labelSource"> {
  // An empty name is equivalent to unnamed: it is a nameless empty line in the list, not a label.
  const name = input.name?.trim();
  if (name !== undefined && name.length > 0) return { label: name, labelSource: "name" };

  const firstLine = firstNonEmptyLine(input.scriptText);
  if (firstLine !== undefined) {
    return { label: boundLabel(firstLine), labelSource: "script" };
  }

  // In theory, submit must carry scriptText). labelSource still reports "script" — the tool is only meant to distinguish
  // "the user name" and "we are born" are two kinds; adding a source value to a branch that should not happen only lets the consumer
  // Write a judgment that never goes stale.
  return { label: input.runId, labelSource: "script" };
}

/** The first non-empty line (trim only). Returns undefined if the whole thing is empty. */
function firstNonEmptyLine(scriptText: string | undefined): string | undefined {
  if (scriptText === undefined) return undefined;
  for (const line of scriptText.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.length > 0) return trimmed;
  }
  return undefined;
}

/**
 * (Not to be left to the maximum and no isolated agent) lone surrogate). Screenshots are external entries written by the model, the line of characters
 * I can have emoji; Half of the agents are not either legal texts, but also let down JSON Configuration code reports errors in certain operations
 * (and create-workflow of boundGraphText, The port load is limited to the same processing).
 */
function boundLabel(value: string): string {
  if (value.length <= DYNAMIC_WORKFLOW_RUN_LABEL_MAX_CHARS) return value;
  const cut = value.slice(0, DYNAMIC_WORKFLOW_RUN_LABEL_MAX_CHARS);
  const lastCode = cut.charCodeAt(cut.length - 1);
  const isHighSurrogate = lastCode >= 0xd800 && lastCode <= 0xdbff;
  return isHighSurrogate ? cut.slice(0, -1) : cut;
}
