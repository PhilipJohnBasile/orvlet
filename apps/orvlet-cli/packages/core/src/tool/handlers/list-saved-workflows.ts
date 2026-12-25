// ============================================================
// ListSavedWorkflows Tool Handler
// ============================================================
// Definition of the workflows saved in the project (= the session work directory).
//
// and ListWorkflowRuns are two different things. The two descriptions explain this: that list is about runs that were executed
// (history, state and runId); this list is about definitions that can be run (list, no status, with name).
// The easy mistake is to confuse "what workflows are available" with "what workflows are running" and then answer the user "you have nothing"
// "workflow" — there are actually five in the project.

import {
  LIST_SAVED_WORKFLOWS_TOOL_NAME,
  ListSavedWorkflowsInputJsonSchema,
  ListSavedWorkflowsInputSchema,
  ListSavedWorkflowsOutputJsonSchema,
  ListSavedWorkflowsOutputSchema,
  SAVED_WORKFLOW_PROJECT_DIR,
  type ListSavedWorkflowsOutput,
  type ModelMessageContent,
} from "@orvlet/contracts";
import type { ToolEntry, ToolHandler } from "../types.js";
import { listSavedWorkflows } from "./saved-workflows/index.js";

const LIST_SAVED_WORKFLOWS_TIMEOUT_MS = 10_000;
/** Unlike ListWorkflowRuns: this list is intentionally light (a single directory scan is enough to answer), and even at 24k only a few dozen remain. */
const LIST_SAVED_WORKFLOWS_MODEL_BYTES = 24_000;

const LIST_SAVED_WORKFLOWS_DESCRIPTION = [
  `Lists the dynamic workflows saved in this project (\`${SAVED_WORKFLOW_PROJECT_DIR}/\`, keyed on the session's working directory) and the global archive (\`~/.orvlet/workflows\`, available from every project). These are workflow DEFINITIONS you can run, not past runs — for the run history use ListWorkflowRuns instead.`,
  "",
  "- Each row gives the name, what the workflow does, when to reach for it, and the arguments it takes.",
  "- Run one by passing its name to CreateWorkflow as `saved: { name, args }`. The user still confirms the run.",
  "- Check here before writing a workflow from scratch: if the project already saved one that fits, running it beats rebuilding it.",
  "- `invalid` lists saved files that could not be read (usually a hand-edited metadata block). They are named so they can be fixed, not silently skipped.",
].join("\n");

const listSavedWorkflowsHandler: ToolHandler = async (input, context) => {
  ListSavedWorkflowsInputSchema.parse(input);

  // cwd is pinned to this session's work directory: the model has no right to scan the whole project, which is also the prerequisite for `sideEffectScope: "none"`.
  const { entries, invalid } = listSavedWorkflows({ cwd: context.workingDirectory ?? "." });

  return {
    workflows: entries,
    // An empty result is fine: a run of empty listings would only add noise to each call.
    ...(invalid.length > 0 ? { invalid } : {}),
  } satisfies ListSavedWorkflowsOutput;
};

/**
 * Output: one XML-ish container + one block per workflow.
 *
 * Its characteristics are intentionally different from ListWorkflowRuns: run rows are information-dense (about 50 chars
 * long, properties packed onto one line), while a saved workflow carries description, time and parameters — these are what the model
 * uses to **select** a workflow; listing them provides exactly the information needed to choose. The row count is much lower (from a few per project
 * to a handful), so one line per entry is fine.
 */
function formatListSavedWorkflowsModelContent(output: unknown): ModelMessageContent {
  const parsed = ListSavedWorkflowsOutputSchema.safeParse(output);
  if (!parsed.success) return "ListSavedWorkflows returned an invalid result.";

  const { workflows, invalid } = parsed.data;

  if (workflows.length === 0 && invalid === undefined) {
    // "This project has no saved workflow" must be stated explicitly: an empty container is easily read as "the tools don't answer".
    return [
      '<saved_workflows count="0">',
      `No workflows are saved in this project yet. Saved definitions live in ${SAVED_WORKFLOW_PROJECT_DIR}/.`,
      "</saved_workflows>",
    ].join("\n");
  }

  const blocks = workflows.map((workflow) => {
    const lines = [
      `<workflow name="${escapeAttribute(workflow.name)}" scope="${workflow.scope}">`,
      `  ${workflow.description}`,
    ];
    if (workflow.whenToUse !== undefined) lines.push(`  When to use: ${workflow.whenToUse}`);
    for (const [key, spec] of Object.entries(workflow.args ?? {})) {
      const notes = [
        spec.type,
        spec.required === true ? "required" : undefined,
        spec.default === undefined ? undefined : `default ${JSON.stringify(spec.default)}`,
      ].filter((note) => note !== undefined);
      const description = spec.description === undefined ? "" : ` — ${spec.description}`;
      lines.push(`  arg ${key} (${notes.join(", ")})${description}`);
    }
    lines.push("</workflow>");
    return lines.join("\n");
  });

  const invalidLines = (invalid ?? []).map(
    (entry) => `<invalid path="${escapeAttribute(entry.path)}">${entry.reason}</invalid>`,
  );

  return [
    `<saved_workflows count="${workflows.length}">`,
    ...blocks,
    ...invalidLines,
    "</saved_workflows>",
  ].join("\n");
}

/** Name and path in attribute: both may be entangled (especially in the path) and non-division can create deform labels. */
function escapeAttribute(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;");
}

export const listSavedWorkflowsToolEntry: ToolEntry = {
  capability: "List the reusable dynamic-workflow definitions saved in this project",
  metadata: {
    name: LIST_SAVED_WORKFLOWS_TOOL_NAME,
    description: LIST_SAVED_WORKFLOWS_DESCRIPTION,
    readOnly: true,
    destructive: false,
    concurrentSafe: true,
    timeoutMs: LIST_SAVED_WORKFLOWS_TIMEOUT_MS,
    maxOutputBytes: LIST_SAVED_WORKFLOWS_MODEL_BYTES,
    sideEffectScope: "none",
    riskLevel: "low",
    needsApproval: false,
  },
  handler: listSavedWorkflowsHandler,
  inputSchema: ListSavedWorkflowsInputJsonSchema,
  outputSchema: ListSavedWorkflowsOutputJsonSchema,
  runtimeInputSchema: ListSavedWorkflowsInputSchema,
  runtimeOutputSchema: ListSavedWorkflowsOutputSchema,
  formatModelContent: formatListSavedWorkflowsModelContent,
  permission: {
    permission: "listSavedWorkflows",
    reason: "ListSavedWorkflows reads the saved workflow definitions of the current project",
    riskLevel: "low",
    sideEffectScope: "none",
    needsApproval: false,
    // There is no entrance subject ( cwd From the session to the bottom), so the pattern only matches the tool name.
    patternSources: ["toolName"],
    alwaysAllowPatternSources: ["toolName"],
    denyPriority: "beforeAsk",
    // Listing saved workflows is a read-only query and does not require execution approval.
  },
  resultBudget: {
    maxInlineBytes: LIST_SAVED_WORKFLOWS_MODEL_BYTES,
    maxModelBytes: LIST_SAVED_WORKFLOWS_MODEL_BYTES,
    strategy: "truncate",
    preview: {
      maxBytes: LIST_SAVED_WORKFLOWS_MODEL_BYTES,
      direction: "head",
    },
  },
  timeout: {
    kind: "timed",
    defaultMs: LIST_SAVED_WORKFLOWS_TIMEOUT_MS,
    maxMs: LIST_SAVED_WORKFLOWS_TIMEOUT_MS,
    allowCallOverride: false,
  },
  cancellation: {
    supported: false,
    cleanup: "none",
    userVisibleMessage:
      "ListSavedWorkflows scans the project's workflow directory synchronously and cannot be cancelled",
  },
  trace: {
    required: true,
    propagateToAdapters: false,
    recordInput: "summary",
    recordOutput: "summary",
  },
};
