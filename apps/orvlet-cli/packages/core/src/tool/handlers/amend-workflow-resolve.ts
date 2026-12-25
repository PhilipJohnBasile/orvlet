// ============================================================
// AmendWorkflow: confirms all of the above (resolveInput and its structured failure)
// ============================================================
//
// Extracted from amend-workflow.ts: since the handler lives with the tool declaration, this is **the only place in the whole flow that reads the port** — giving the model
// The entry is one percent of the "execution facts that will happen". Every field that can be ignored follows the same rule (omission follows the predecessor), and the three are here
// Precedence (three routes, see amend-workflow-source.ts): the sub-model and the sub-model hook, authority.
// The confirmation window and the handler share one rule: a number or nothing, a canonical form or nothing.

import {
  AmendWorkflowInputSchema,
  type AmendWorkflowInput,
  type AmendWorkflowPredecessor,
  type DynamicWorkflowRunSnapshot,
  type ModelCatalogPort,
} from "@orvlet/contracts";
import type {
  ToolHandlerFailure,
  ToolInputResolutionContext,
  ToolInputResolutionResult,
} from "../types.js";
import {
  SUBAGENT_MODEL_UNAVAILABLE,
  clampWorkflowMaxConcurrency,
} from "./create-workflow-source.js";
import {
  AMEND_WORKFLOW_ERROR_CODE,
  refuseUnchangedScript,
  resolveAmendScript,
} from "./amend-workflow-source.js";
import { resolveModelReference } from "./model-reference.js";
import { workflowRunNotFoundFailure } from "./workflow-run-introspection.js";

export {
  AMEND_WORKFLOW_ERROR_CODE,
  scriptUnavailableFailure,
  validateAmendWorkflowSource,
} from "./amend-workflow-source.js";

/** The predecessor does not exist: reuse the internal tool `run_not_found`, just add a `run_id`. */
export function predecessorNotFoundFailure(runId: string): ToolHandlerFailure {
  const base = workflowRunNotFoundFailure(runId);
  return {
    ...base,
    message: `${base.message} Nothing was stopped or created: \`run_id\` pointed at a run that does not exist — pass an existing run's ID (see ListWorkflowRuns), or start a fresh run with CreateWorkflow.`,
  };
}

/**
 * This is the only place in the whole flow that reads the port: `run_id` is resolved to `predecessor`, and the facts are written back into the box.
 *
 * Permissions (this session) run without confirmation (permission/service.ts), unlike the confirmation window ("it is still running, it will be stopped").
 * It is read here, and both must be synchronized before the handler, so it can only be counted here. **Unconditional override**: whatever model supplies
 * a `predecessor`, faking it has no effect. The predecessor does not exist here — do not play a one-off flawed failure confirmation window.
 *
 * The order cannot be changed: predecessor lookup (absent → `run_not_found`, unrelated to the script) → fix a script (read the document or read the predecessor)
 * (archive; fail when the name cannot be read) → unchanged (`script_unchanged`). If a step is reordered, a run that does not exist
 * would be reported first as an error because the document cannot be read out, and the model would go fix something that is not a problem at all.
 *
 * When the port is absent (non-connected host), the script (inline or file) is released as usual: the handler goes down the "only typecheck",
 * no-execution path, consistent with CreateWorkflow; permission cannot read `predecessor` and asks as usual. If no source is given
 * at all, fail — it cannot be degraded to "only typecheck", because there is nothing to compile.
 */
export async function resolveAmendWorkflowInput(
  input: unknown,
  context: ToolInputResolutionContext,
): Promise<ToolInputResolutionResult> {
  const parsed = AmendWorkflowInputSchema.safeParse(input);
  if (!parsed.success) return { result: true, input };
  const cwd = context.workingDirectory ?? ".";
  const port = context.dynamicWorkflowRunPort;
  if (port === undefined) {
    const {
      predecessor: _forged,
      max_concurrency: requested,
      subagent_model: _model,
      script_line_offset: _offset,
      ...rest
    } = parsed.data;
    void _forged;
    void _model;
    void _offset;
    // Without a port there is no front drive or roof `null` (the "super" and the "super-super" are both absent and the number has gone).
    // After the unification, the entry will always be of the form "one number or none".
    const subagentModel = resolveAmendSubagentModel(
      parsed.data.subagent_model,
      undefined,
      context.modelCatalogPort,
    );
    if (!subagentModel.result) return subagentModel;
    const script = await resolveAmendScript({
      model: parsed.data,
      cwd,
      port,
      predecessorScriptPath: undefined,
    });
    if (!script.result) return script;
    return {
      result: true,
      input: {
        ...rest,
        ...script.fields,
        ...(typeof requested === "number" ? { max_concurrency: requested } : {}),
        ...subagentModel.field,
      },
    };
  }
  const snapshot = await port.getTask(parsed.data.run_id);
  if (snapshot === undefined) return predecessorNotFoundFailure(parsed.data.run_id);
  const subagentModel = resolveAmendSubagentModel(
    parsed.data.subagent_model,
    snapshot.subagentModel,
    context.modelCatalogPort,
  );
  if (!subagentModel.result) return subagentModel;
  const script = await resolveAmendScript({
    model: parsed.data,
    cwd,
    port,
    predecessorScriptPath: snapshot.scriptPath,
  });
  if (!script.result) return script;
  const unchanged = await refuseUnchangedScript({
    port,
    model: parsed.data,
    resolvedScript: script.fields.script,
    described: script.described,
  });
  if (unchanged !== undefined) return unchanged;
  const {
    predecessor: _forged,
    max_concurrency: _tristate,
    subagent_model: _model,
    // Transition and `predecessor` behave the same: if resolution fails, everything the model supplied is dropped and recomputed from the file below.
    script_line_offset: _offset,
    ...rest
  } = parsed.data;
  void _forged;
  void _model;
  void _offset;
  const resolved: AmendWorkflowInput = {
    ...rest,
    ...script.fields,
    ...resolveAmendMaxConcurrency(
      parsed.data.max_concurrency,
      snapshot.maxConcurrency,
      port.concurrencyCeiling?.(),
    ),
    ...subagentModel.field,
    predecessor: {
      ...describePredecessor(snapshot, context.sessionId),
      ...(script.inherited ? { script_inherited: true as const } : {}),
    },
  };
  return { result: true, input: resolved };
}

/**
 * The sub-agent model is a single one, combined with the above
 * same canonical-form agreement — the three places live only here; the confirmation window and the handler only ever see "a canonical form or nothing":
 *
 *   - A string → resolve it; failing to resolve does not fail the whole call (nothing stops, nothing builds, no window opens).
 *   - `null` → clear it, the key disappears entirely (a new run falls back to the session model).
 *   - omitted → the predecessor stays the predecessor, and it is **resolved again**. It may be days old, and the model may have been later
 *     deleted or interrupted; if it cannot be resolved again, that should surface when the first sub-agent speaks, rather than looking like a runtime failure.
 *
 * The two sources are handled separately when the directory is absent: the model itself supplies a string, like `CreateWorkflow`, and it is refused (the host cannot understand it),
 * rather than silently ignored; and **the follower**, the one that was passed through — the predecessor resolved at the time, for this call
 * a field not mentioned at all would make the whole repair fail, blaming the user for a host connection gap.
 */
function resolveAmendSubagentModel(
  requested: string | null | undefined,
  inherited: string | undefined,
  catalog: ModelCatalogPort | undefined,
): { result: true; field: { subagent_model?: string } } | ToolHandlerFailure {
  const choice = resolveAmendSubagentModelChoice(requested, inherited, catalog);
  if (choice.ok) {
    return {
      result: true,
      field: choice.canonical === undefined ? {} : { subagent_model: choice.canonical },
    };
  }
  // An inherited failure must be clearly marked **inherited**: this call does not mention the model name, so resolve directly.
  // If the diagnosis is thrown at it, it will think it passed the parameter wrong, and then try again.
  return subagentModelFailure(
    choice.inherited
      ? `This amend inherited the predecessor run's subagent model (\`${choice.text}\`), which is no longer usable. ${choice.message}\n\nPass \`subagent_model: null\` to run the revision on the session model instead.`
      : choice.message,
  );
}

/**
 * The sub-agent model failure **body** is shared by the tool and the GUI (config → runtime of amendWorkflowRunSettings)
 * (shared code, not copied); both only differ in how the failure is **reported**.
 * They differ as above — the tool reports to the model (suggesting `subagent_model: null`), the GUI reports to the human (a diagnosis in the message ACK).
 *
 * The result: a missing `canonical` means the "session model"; the failure carries `inherited` (the failure used together with the resolution diagnosis).
 */
export function resolveAmendSubagentModelChoice(
  requested: string | null | undefined,
  inherited: string | undefined,
  catalog: ModelCatalogPort | undefined,
):
  | { ok: true; canonical?: string }
  | { ok: false; inherited: boolean; text: string; message: string } {
  if (requested === null) return { ok: true };
  const text = requested ?? inherited;
  if (text === undefined) return { ok: true };
  if (catalog === undefined) {
    return requested === undefined
      ? { ok: true, canonical: text }
      : { ok: false, inherited: false, text, message: SUBAGENT_MODEL_UNAVAILABLE };
  }
  const resolution = resolveModelReference(text, catalog.listModels());
  if (!resolution.ok) {
    return { ok: false, inherited: requested === undefined, text, message: resolution.message };
  }
  return { ok: true, canonical: resolution.canonical };
}

/** Resolution failure → structured business failure message prefix (shared with the remaining codes of this document). */
function subagentModelFailure(message: string): ToolHandlerFailure {
  return {
    result: false,
    errorCode: AMEND_WORKFLOW_ERROR_CODE.SUBAGENT_MODEL,
    message: `workflow_subagent_model_unresolved: ${message} Nothing was stopped or created.`,
  };
}

/**
 * Three of the world’s top three are:
 *
 *   - Number of → to `[1, The roof]`;
 *   - `null` → Remove, the key all disappears (new) run Running on the roof;
 *   - to ignore → Take the front line up. Photo**Just below the roof**with `maxConcurrency`, “First drive has not been set.”
 * Matches predecessor run configuration when resolving amended workflow parameters.
 *     It was on another machine (a different roof).
 *
 * The three-stand only lives here: confirming the window and handler After that, only “one number or no”.
 */
export function resolveAmendMaxConcurrency(
  requested: number | null | undefined,
  inherited: number | undefined,
  ceiling: number | undefined,
): { max_concurrency?: number } {
  if (requested === null) return {};
  const resolved = requested ?? inherited;
  if (resolved === undefined) return {};
  return { max_concurrency: clampWorkflowMaxConcurrency(resolved, ceiling) };
}

function describePredecessor(
  snapshot: DynamicWorkflowRunSnapshot,
  sessionId: string | undefined,
): AmendWorkflowPredecessor {
  // Imagine quickly `status` It is the word of the tracker stopped broken cancelled …); The true word is `runStatus`, only when
  // The end is present — unfinished reading running (pending here and running no difference: they will be amend to stop).
  const status = snapshot.runStatus ?? "running";
  return {
    ...(snapshot.name === undefined ? {} : { name: snapshot.name }),
    status,
    ...(snapshot.stopReason === undefined ? {} : { stop_reason: snapshot.stopReason }),
    owned_by_this_session:
      sessionId !== undefined &&
      snapshot.parentSessionId !== undefined &&
      snapshot.parentSessionId === sessionId,
  };
}
