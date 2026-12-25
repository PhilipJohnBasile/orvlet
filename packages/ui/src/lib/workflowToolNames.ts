/**
 * Workflow family tools are identified **by name**, combining three originally separate matchers:
 * - Recyclable workflow: `SaveWorkflow` / `ListSavedWorkflows`;
 * - Escalation to question: `escalate` / `ResolveWorkflowQuestion`;
 * - Observation and recovery: `GetWorkflowRun` / `ListWorkflowRuns` / `EvalWorkflowSnippet` and `ResumeWorkflowRun`;
 * - Model catalogue: `ListModels`.
 *
 * Why not use `resolveToolCallIdentity`: the tool names are not in `packages/shared`'s
 * `ORVLET_KNOWN_TOOL_NAMES` by RY, so identity will only return `unknown` for them, and distribution will fall into raw JSON and the card.
 *
 * These determinations must be made **before** family distribution: the `workflow` family's bottom branch is the CreateWorkflow
 * card (`resolveRenderer.ts`) with operating confirmation block (`PermissionDialog.tsx`). Once someone registers these names
 * into the workflow family, Save and listing will be quietly rendered as "Create Workflow" — Save the confirmation window will even grow
 * Cause and Refine Options. Identifying by name first establishes the two worlds before registration.
 */

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeToolToken(value: unknown): string {
  // Following cron-create.tsx, unify to one: remove the case and underscore distinction, `SaveWorkflow` / `save_workflow`
  // Both naming styles are fateful.
  return typeof value === "string" ? value.toLowerCase().replace(/[^a-z0-9]/gu, "") : "";
}

interface WorkflowToolNameSource {
  toolName?: string | null;
  kind?: string | null;
  title?: string | null;
  raw?: unknown;
}

function matchesToolName(source: WorkflowToolNameSource, token: string): boolean {
  const rawNames = isPlainRecord(source.raw)
    ? [source.raw.toolName, source.raw.tool_name, source.raw.name]
    : [];
  return [source.toolName, source.kind, source.title, ...rawNames].some(
    (value) => normalizeToolToken(value) === token,
  );
}

export function isSaveWorkflowToolCall(source: WorkflowToolNameSource): boolean {
  return matchesToolName(source, "saveworkflow");
}

export function isListSavedWorkflowsToolCall(source: WorkflowToolNameSource): boolean {
  return matchesToolName(source, "listsavedworkflows");
}

export function isEscalateToolCall(source: WorkflowToolNameSource): boolean {
  return matchesToolName(source, "escalate");
}

export function isResolveWorkflowQuestionToolCall(source: WorkflowToolNameSource): boolean {
  return matchesToolName(source, "resolveworkflowquestion");
}

export function isGetWorkflowRunToolCall(source: WorkflowToolNameSource): boolean {
  return matchesToolName(source, "getworkflowrun");
}

export function isListWorkflowRunsToolCall(source: WorkflowToolNameSource): boolean {
  return matchesToolName(source, "listworkflowruns");
}

export function isEvalWorkflowSnippetToolCall(source: WorkflowToolNameSource): boolean {
  return matchesToolName(source, "evalworkflowsnippet");
}

export function isResumeWorkflowRunToolCall(source: WorkflowToolNameSource): boolean {
  return matchesToolName(source, "resumeworkflowrun");
}

/**
 * Model catalogue. The same quantity is determined by name:
 * `ListModels` is not in the known tool table, so the card will render that entry with the providerId model's original text.
 */
export function isListModelsToolCall(source: WorkflowToolNameSource): boolean {
  return matchesToolName(source, "listmodels");
}

/**
 * Creation entry. Renderer distribution continues to go to the `workflow` family (its bottom is the creation card); this is determined by name only for readers who do not go through distribution:
 * Compilation feedback links are identified in the line window.
 * Every time it is created, family amendments will also be included.
 */
export function isCreateWorkflowToolCall(source: WorkflowToolNameSource): boolean {
  return matchesToolName(source, "createworkflow");
}

/**
 * Repair entrance **registered** into the workflow
 * family (Confirm window family; choose to run the confirmation block), but the tool line remains in the name: the same create-workflow replacement of renderers
 * A one-word-modified set, not painted in the family's bottom as a normal "create workflow" card.
 */
export function isAmendWorkflowToolCall(source: WorkflowToolNameSource): boolean {
  return matchesToolName(source, "amendworkflow");
}
