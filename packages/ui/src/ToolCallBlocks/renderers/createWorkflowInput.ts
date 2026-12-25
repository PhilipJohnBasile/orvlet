/**
 * Read rules for the CreateWorkflow tool.
 *
 * Separated from `create-workflow.tsx`: these are pure functions, while the card component itself follows the run state/diagnostics/linear growth of interaction,
 * Both split the file at one point because of oxlint max-lines(400) (`rows.ts → toolDisplay.ts`,
 * `ToolCallBlocks.tsx → resolveRenderer.ts`). This file contains no JSX and does not touch rendering.
 *
 * One definition, three consumers—the chat card, the run confirmation window, and the run details page—share the same entry on any side
 * and do not parse different results.
 */

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readTrimmedString(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Rendering is split by kind (the run "review" only holds while `running`—the script
 * was already parsed once before the `prepareApproval` confirmation window opened, and the model writing the script under `inputStreaming` may
 * last a few seconds. This location only recognizes the absence of the adapter as originally attached to v4; the absence is not expected.
 *
 * `amend` replaces the wording in real time:
 * The same renderer, the same set of positions, just different words—the model is not starting anything, but changing what the user is looking at.
 */
export function readWorkflowKindMessageId(raw: unknown, isRunning: boolean, amend = false): string {
  const ids = amend ? AMEND_KIND_IDS : CREATE_KIND_IDS;
  if (!isRunning) {
    return ids.ran;
  }

  const v4Status = isPlainRecord(raw) ? raw.v4Status : undefined;
  if (v4Status === "inputStreaming") {
    return ids.writing;
  }
  if (v4Status === "pendingApproval") {
    return ids.awaitingConfirmation;
  }

  return ids.running;
}

/**
 * Wording for the pre-launch workflow tool layout:
 * - Not started (displayed when `ok === false`): draft to be amended;
 * - Failed: error state;
 * - Writing/revising: currently streaming edits in response to feedback;
 * - Awaiting confirmation: ready for user approval.
 */
export function readWorkflowPrelaunchKindMessageId(
  phase: { compileErrors: boolean; failed: boolean; writing: boolean; revising: boolean },
  amend: boolean,
): string {
  const ids = amend ? AMEND_KIND_IDS : CREATE_KIND_IDS;
  if (phase.compileErrors) return ids.draft;
  if (phase.failed) return ids.ran;
  if (phase.writing) return phase.revising ? ids.revising : ids.writing;
  return ids.awaitingConfirmation;
}

interface WorkflowKindIds {
  writing: string;
  revising: string;
  awaitingConfirmation: string;
  running: string;
  ran: string;
  draft: string;
}

const CREATE_KIND_IDS: WorkflowKindIds = {
  writing: "chat.toolCall.workflow.writing",
  revising: "chat.toolCall.workflow.revising",
  awaitingConfirmation: "chat.toolCall.workflow.awaitingConfirmation",
  running: "chat.toolCall.workflow.running",
  ran: "chat.toolCall.workflow.ran",
  draft: "chat.toolCall.workflow.draft",
};

/** Wording for modification. `running` has no special wording: review and creation are the same thing, handled the same way. */
const AMEND_KIND_IDS: WorkflowKindIds = {
  writing: "chat.toolCall.workflow.amend.writing",
  revising: "chat.toolCall.workflow.amend.revising",
  awaitingConfirmation: "chat.toolCall.workflow.amend.awaitingConfirmation",
  running: "chat.toolCall.workflow.running",
  ran: "chat.toolCall.workflow.amend.ran",
  draft: "chat.toolCall.workflow.amend.draft",
};

/** The CreateWorkflow tool's optional display name input; the chat card and the run confirmation window share the same reading rules. */
export function readWorkflowName(input: unknown): string | undefined {
  if (isPlainRecord(input) && typeof input.name === "string") {
    const trimmed = input.name.trim();
    if (trimmed.length > 0) {
      return trimmed;
    }
  }

  return undefined;
}

/** The CreateWorkflow tool's script text input; the chat card and the run confirmation window share the same reading rules. */
export function readWorkflowScript(input: unknown): string | undefined {
  if (isPlainRecord(input) && typeof input.script === "string" && input.script.length > 0) {
    return input.script;
  }

  return undefined;
}

/**
 * The AmendWorkflow entry point is the amended run (`run_id`). It supersedes for this run: a new screenshot run, cached from this point on,
 * and the previous run is still running and is stopped first.
 *
 * Same discipline as `readWorkflowScript`: go **entering the corridor** rather than display, so lineage facts are zero
 * loaded. This only makes sense for AmendWorkflow—CreateWorkflow has no `run_id` input.
 */
export function readWorkflowAmendTarget(input: unknown): string | undefined {
  return isPlainRecord(input) ? readTrimmedString(input.run_id) : undefined;
}

/**
 * The AmendWorkflow entry point is backfilled by the CLI `resolveInput` with pre-run facts: the confirmation window uses `status` to say whether to display "it's still running and will be stopped."
 * The read-only confirmation window uses two fields; the authority to determine this is read from `owned_by_this_session` on the CLI side; the UI does not see it.
 */
interface WorkflowAmendPredecessor {
  status: string | undefined;
  name: string | undefined;
}

export function readWorkflowAmendPredecessor(input: unknown): WorkflowAmendPredecessor | undefined {
  if (!isPlainRecord(input) || !isPlainRecord(input.predecessor)) {
    return undefined;
  }
  const predecessor = input.predecessor;
  return {
    status: readTrimmedString(predecessor.status),
    name: readTrimmedString(predecessor.name),
  };
}

/**
 * `max_concurrency`: the maximum number of sub-agents the user requests to run concurrently for this run. Create and Amend use the same field name, so there is only one reading rule.
 *
 * Integer handling: Amend's `null` (remove the upper limit) and absence in the confirmation window mean the same thing—no limit, so this line is not shown.
 * The value here **is the one that will take effect**: both tools' `resolveInput` clamp the cap before the window opens, so no clamping is done here—it
 * has no cap, nor does it need one after the run starts.
 * The run header chip shows min(this world, shared cap), which is another matter.)
 */
export function readWorkflowMaxConcurrency(input: unknown): number | undefined {
  if (!isPlainRecord(input)) {
    return undefined;
  }
  const value = input.max_concurrency;
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : undefined;
}

/**
 * `subagent_model`: **the child agent's** model for this run.
 * Same discipline as `max_concurrency`: Create and Amend use the same field name, so only one reading rule.
 *
 * Only non-empty strings: Amend's `null` (return to session model) means the same as absence in the confirmation window—the agent follows the session
 * model, so no second model is specified; this line is not shown. **It is the one that will take effect**: both tools'
 * `resolveInput` parse the name given by the user into the canonical string `providerId/modelId[$level]` before the confirmation window opens,
 * and names that cannot be parsed cannot reach the window, so there is no form validation here—the UI is not a second parser.
 */
export function readWorkflowSubagentModel(input: unknown): string | undefined {
  return isPlainRecord(input) ? readTrimmedString(input.subagent_model) : undefined;
}

/**
 * This modified scripts along the front drive.
 * The two sides each have a proof, and the reading is only this:
 *
 *   - The window is read CLI `resolveInput` The scripts are already inside,`predecessor.script_inherited`
 *     It is said that it is used;
 *   - The chat card is **the model issued** entry (the input from flowing
 *     parameters, recharge occurs after that): two script sources
 *     `script` and `path` **all of** no, it is just missing the script
 *     `script` not counted — `path` modification (script files "the same
 *     is not normal `script`, and it is just a changed script.
 *
 * The second is only entering **after writing** established — the script
 * may not yet have come, the caller is responsible only for the
 * `inputStreaming` time to ask. The entry is not recorded (fast-cutting
 * to preview, shape unknown) and everything is constantly said.
 */
export function readWorkflowAmendScriptInherited(input: unknown): boolean {
  if (!isPlainRecord(input)) {
    return false;
  }
  if (isPlainRecord(input.predecessor) && input.predecessor.script_inherited === true) {
    return true;
  }
  return readWorkflowScript(input) === undefined && readTrimmedString(input.path) === undefined;
}

/**
 * Judgment on the chat card: This line entry says "Using pre-run
 * screenshots." The entry is cut to a preview when this is not stated — there was a short bit, not a script. The caller is responsible only for the **Written by** modified question
 * (The scripts may not have arrived yet.)
 */
export function readWorkflowCardKeptScript(toolCall: {
  input: unknown;
  snapshotRefs?: readonly { field: string }[];
}): boolean {
  const trimmed = (toolCall.snapshotRefs ?? []).some((ref) => ref.field === "input");
  return !trimmed && readWorkflowAmendScriptInherited(toolCall.input);
}

/** The aircraft is still flying ( pending / running): The amendment will stop it first. */
export function isWorkflowAmendPredecessorLive(
  predecessor: WorkflowAmendPredecessor | undefined,
): boolean {
  return predecessor?.status === "running" || predecessor?.status === "pending";
}

/**
 * CreateWorkflow In the entrance saved Source of workflow (re-use workflow) spec The “unified form”:
 * `{name, script, saved: {name, args, path, scope}}`).
 *
 * and `readWorkflowScript` the same discipline: these fields go
 * **entering the corridor** rather than display, so chat cards and
 * running confirmation windows share this reading rule, both places do
 * not analyze each other. `saved` absence is the internal submission,
 * not down — the line-up path continues to be the way it looks today.
 */
export interface WorkflowSavedSource {
  name: string;
  path: string | undefined;
  scope: string | undefined;
  /** Examination after re-filling the real insert bag. absence or shape is uncompatible when the empty object, never undefined. */
  args: Record<string, unknown>;
}

export function readWorkflowSaved(input: unknown): WorkflowSavedSource | undefined {
  if (!isPlainRecord(input) || !isPlainRecord(input.saved)) {
    return undefined;
  }

  const saved = input.saved;
  // The name is the identity of this source: not reading the name is as not a source, rather than rendering a empty logo.
  const name = typeof saved.name === "string" ? saved.name.trim() : "";
  if (name.length === 0) {
    return undefined;
  }

  return {
    name,
    path: readTrimmedString(saved.path),
    scope: readTrimmedString(saved.scope),
    args: isPlainRecord(saved.args) ? saved.args : {},
  };
}

/**
 * The real / default value display form: the original string (reference
 * will only add noise to the Chinese real), the rest go JSON — four types
 * of information (string / number / boolean / json) can be read from
 * here.
 */
export function formatWorkflowArgValue(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }

  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    // Unarranged values, such as cycle references, should not let the entire confirmation window collapse.
    return String(value);
  }
}
