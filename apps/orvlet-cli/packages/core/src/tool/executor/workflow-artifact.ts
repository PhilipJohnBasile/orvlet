/**
 * The ordering rules of the workflow run product are shared in two core places: the completed notification `<result>` (background-tasks.ts)
 * and the runtime task item `resultText` (background-task-registry.ts, TaskOutput's only source).
 *
 * **moved to `@orvlet/contracts`** (`interfaces/dynamic-workflow-run.port.ts`, along with
 * `boundDynamicWorkflowRunEventPayload`), because a third consumer was added: bootstrap of v4
 * projects must compute `workflowRuns.reports[].preview` (the Results area of the detail page) according to the same rules. bootstrap must not
 * import core's internal module, while copying an ordering rule is "the same value looks different in the notification and on the panel."
 * This is one source. A re-export is kept here, so that the two import sites in core do not move.
 */
import { serializeWorkflowArtifact } from "@orvlet/contracts";

export { serializeWorkflowArtifact };

/**
 * The budget for the `<reports>` section in the completion notification: the whole set is limited to this many characters.
 *
 * The notification is capped at 120k at the end, but that is the **last** resort: it first truncates the fields behind it. Progressive
 * output can be opened at 256; it drops `<result>` and `<error>` from the notification — those two are what the model looks at first.
 * This section has its own budget.
 */
const WORKFLOW_REPORTS_PREVIEW_MAX_CHARS = 8_000;
/** One of the sections. A single 32KB result should not eat the entire budget, or the following 10 items would not fit in. */
const WORKFLOW_REPORT_ITEM_MAX_CHARS = 2_000;

interface WorkflowReportsNotificationSection {
  /** **The real count** (not the number of paragraphs). */
  count: number;
  /** the actual number of items given in the preview; if less than count, the preview is local. */
  shown: number;
  preview: string;
}

/**
 * Journal the report items → the `<reports>` part of the completion notification (summary of completed / failed / cancelled).
 *
 * Truncation and counting are **both important**: the count is the primary agent's signal to "take back the local preview, the total and the possible run id."
 * Truncation alone for the preview would make the model think it sees everything; counting alone is equivalent to returning no result.
 *
 * Returns `undefined` when zero; the caller has left the whole field absent — nobody wants an empty `<reports>`.
 */
export function buildWorkflowReportsNotificationSection(
  items: readonly unknown[] | undefined,
): WorkflowReportsNotificationSection | undefined {
  if (items === undefined || items.length === 0) return undefined;

  const lines: string[] = [];
  let used = 0;
  for (const [index, item] of items.entries()) {
    const text = clip(serializeWorkflowArtifact(item) ?? "", WORKFLOW_REPORT_ITEM_MAX_CHARS);
    const line = `[${index + 1}] ${text}`;
    // At least give one: a super-long product is also more than"Reported 11 No one, but no one"is useful.
    if (lines.length > 0 && used + line.length + 1 > WORKFLOW_REPORTS_PREVIEW_MAX_CHARS) break;
    lines.push(line);
    used += line.length + 1;
  }

  return { count: items.length, shown: lines.length, preview: lines.join("\n") };
}

/**
 * manifest The load (`WorkflowNotificationMeta.reports`)of `<reports>` The one, and the above
 * **Notification of the text**The same source is sorted by one section (`serializeWorkflowArtifact`), Just produced **string[]**
 * Not a good text — manifest by GUI rendering it into a number preview, the fusion will let it break down again.
 *
 * The boundary is different from the section where the notification text is intended to be: article by article here ≤500, most of 8 synchronization (synchronization of shared of `workflowNotificationMetaSchema` — the superstition will allow turnHeader row when the stock zod and rejected).
 * `count` is the actual count: count !== shown indicates preview truncation.
 *
 * Return to Zero `undefined`, The calling party, according to this, laid the entire field absent.
 */
export function buildWorkflowReportsManifestSection(
  items: readonly unknown[] | undefined,
): { count: number; shown: number; preview: string[] } | undefined {
  if (items === undefined || items.length === 0) return undefined;

  const preview: string[] = [];
  for (const item of items) {
    if (preview.length >= WORKFLOW_NOTIFICATION_REPORTS_MAX_ITEMS) break;
    preview.push(clip(serializeWorkflowArtifact(item) ?? "", WORKFLOW_NOTIFICATION_REPORT_ITEM_MAX_CHARS));
  }
  return { count: items.length, shown: preview.length, preview };
}

/** manifest The product is presented in the pre-view area ( shared schema: ≤500 The characters). */
const WORKFLOW_NOTIFICATION_REPORT_ITEM_MAX_CHARS = 500;
/** manifest A maximum number of pre-view ( shared schema: ≤8 The article). */
const WORKFLOW_NOTIFICATION_REPORTS_MAX_ITEMS = 8;

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

