// ============================================================
// CreateWorkflow - Introduction and integration
// ============================================================
//
// This module is where **the two sources are merged into one script**; it is also the only place in the whole process that reads from disk. The flow point must stay single:
// Leaving it to the back handler: it will gradually get stuck at the handler branch, and the next person will naturally open another "save" run special.
// Handling of the "shell path"; the first victim of the shell path was
// the confirmation window — it will start showing different bytes from
// what will be executed.

import {
  CREATE_WORKFLOW_ARGS_WITHOUT_PATH_ERROR,
  CREATE_WORKFLOW_SOURCE_ERROR,
  CreateWorkflowInputSchema,
  type CreateWorkflowInput,
  type ModelCatalogPort,
  type SavedWorkflowArgsDeclaration,
  type SavedWorkflowScope,
} from "@orvlet/contracts";
import type { ToolHandlerFailure, ToolInputResolutionResult } from "../types.js";
import { resolveModelReference } from "./model-reference.js";
import {
  listSavedWorkflows,
  resolveSavedWorkflow,
  validateWorkflowArgs,
} from "./saved-workflows/index.js";
import { writeWorkflowDraft } from "./workflow-drafts.js";
import { readWorkflowScriptFile } from "./workflow-path-source.js";

/** Business failure error code, following the same practice as existing handler failures. */
const CREATE_WORKFLOW_FAILURE_CODE = 400;

function failure(message: string): ToolHandlerFailure {
  return { result: false, errorCode: CREATE_WORKFLOW_FAILURE_CODE, message };
}

/**
 * Source 3, choice 1 (additional): `args` is only correct when it goes
 * with `path` — **the entry the model issues** is established.
 *
 * This cannot be written in zod: after unification, `script` together with `saved` / `path` is a legal combination, and the schema would be
 * blown up by the handler’s parse and the hook’s second check — and it
 * fails only on the non-inline path.
 */
export function validateCreateWorkflowSource(
  input: unknown,
): { result: true } | ToolHandlerFailure {
  const parsed = CreateWorkflowInputSchema.safeParse(input);
  // The schema failure itself is handled by the executor at the earliest point; here there is only an XOR.
  if (!parsed.success) return { result: true };
  const sources = [parsed.data.script, parsed.data.saved, parsed.data.path].filter(
    (source) => source !== undefined,
  );
  if (sources.length !== 1) return failure(CREATE_WORKFLOW_SOURCE_ERROR);
  // `args` and `path` are returned together as `saved`; the real entry point is `saved.args`. The inline script has no statements to test, so it is silent.
  // Ignoring this will make the caller think the parameters have taken effect, while the script sees `args` as empty.
  if (parsed.data.args !== undefined && parsed.data.path === undefined) {
    return failure(CREATE_WORKFLOW_ARGS_WITHOUT_PATH_ERROR);
  }
  return { result: true };
}

/**
 * The upper bound is: `[1, ceiling]`.
 * The ceiling value is **clamped, not rejected**—the model says, "For values over 32 the user wants an upper limit, not an error report."
 *
 * When the ceiling is unknown (the port is absent, or the host's port has no `concurrencyCeiling`), the value reachable on the port will be used.
 * Here, a slightly smaller value will only make the confirmation window show a large number; refusing to execute would collapse the whole path.
 *
 * `CreateWorkflow` and `AmendWorkflow` share this function: the same number produces different results on the two tools.
 * Discrepancies are found only when the user changes one concurrency value.
 */
export function clampWorkflowMaxConcurrency(value: number, ceiling: number | undefined): number {
  // The value has passed schema validation (positive integer), but the lower bound is still asserted: this helper is a shared entry point for the two tools' schema.
  // Do not let 0 or negative values pass.
  const atLeastOne = Math.max(1, value);
  return ceiling === undefined ? atLeastOne : Math.min(atLeastOne, Math.max(1, ceiling));
}

/**
 * Unified result for the sub-agent model: either a parsed standard form or a business failure.
 *
 * Different places use `result` rather than creating an `ok`: call sites can `return` on failure, and
 * `ToolHandlerFailure` is determined by `result: false`.
 */
type SubagentModelResolution = { result: true; canonical?: string } | ToolHandlerFailure;

/**
 * `subagent_model` is a standard form (`CreateWorkflow` accounts for half; `AmendWorkflow`'s third is
 * amend-workflow.ts; both sides share `resolveModelReference`).
 *
 * If the port is absent and the field is present, it is **clearly rejected**; a host that does not resolve the string continues, and in the end will
 * fail the first time the sub-agent starts—far from the user's click confirmation, so it looks like a model problem.
 */
function resolveCreateSubagentModel(
  requested: string | undefined,
  catalog: ModelCatalogPort | undefined,
): SubagentModelResolution {
  if (requested === undefined) return { result: true };
  if (catalog === undefined) return failure(SUBAGENT_MODEL_UNAVAILABLE);
  const resolution = resolveModelReference(requested, catalog.listModels());
  // If unresolved, the whole call fails: nothing starts and the confirmation window does not open (the same way as "Save Definition does not exist").
  if (!resolution.ok) return failure(resolution.message);
  return { result: true, canonical: resolution.canonical };
}

/** The host has no model directory refusal document (`AmendWorkflow` Shared, therefore, is a constant quantity rather than an internal string). */
export const SUBAGENT_MODEL_UNAVAILABLE =
  "This host cannot choose a subagent model; omit subagent_model.";

/**
 * This is the fact that the entrance to the unification is the fact**The constant function**(not performed at a single drive); saved Source analysis of documents,
 * Examination, re-fill the default value, write a copy of the work, produce `{name, script, saved: {name, args, path, scope,
 * draft}}`; `path` The source read that file (with the metadata blocks remove the blocks and test it) `args`), produced
 * `{name, script, path, args?, script_line_offset?}`.
 *
 * After the unification `script` You must be there, so go down hook, The authority rules, prepareApproval, handler)The Three Articles
 * The source is the same code.`saved` / `path` After that only**The dragon to the pulse**: run The bottom of the label, the actual persistence and
 * The records of the script files read them, performing a byte without reading them.
 *
 * `ceiling` It is the roof of the aircraft`port.concurrencyCeiling?.()`, (b) In absentia without puncture;`catalog` It is a machine
 * The model list (`context.modelCatalogPort`, The absence is not the choice of a model).`max_concurrency` and
 * `subagent_model` All top fields, three sources are treated in the same way.
 */
export async function resolveCreateWorkflowInput(
  input: unknown,
  cwd: string,
  ceiling?: number,
  catalog?: ModelCatalogPort,
): Promise<ToolInputResolutionResult> {
  const parsed = CreateWorkflowInputSchema.safeParse(input);
  if (!parsed.success) return { result: true, input };
  const model: CreateWorkflowInput = parsed.data;
  const requested = model.max_concurrency;

  // Model analysis is set before reading the disk: three sources are the same section of code, and the unsolved calls should not first scan the disk.
  const subagentModel = resolveCreateSubagentModel(model.subagent_model, catalog);
  if (!subagentModel.result) return subagentModel;
  const subagentModelField =
    subagentModel.canonical === undefined ? {} : { subagent_model: subagentModel.canonical };
  const clampedField =
    requested === undefined
      ? {}
      : { max_concurrency: clampWorkflowMaxConcurrency(requested, ceiling) };

  if (model.path !== undefined) {
    return resolvePathSource(model, model.path, cwd, {
      ...clampedField,
      ...subagentModelField,
    });
  }

  // Inner Union: inner union route must not be touched by one plate —
  // this is the “zero return” form.
  if (model.saved === undefined) {
    // The two exceptions are "rewrite it, and it does not read the disk; do not rewrite it, and the confirmation window shows what will not take effect".
    // Upper, and not yet to be one percent standard form model name. both are not moving when still by bits constant and so on.
    const clamped =
      requested === undefined ? undefined : clampWorkflowMaxConcurrency(requested, ceiling);
    // The model name is**The original**Not to enter `model.subagent_model`: schema with `.trim()`, There are both ends
    // The empty string is dissolved equally to the standard form, while the constant layout will allow the confirmation window to display the empty series.
    const rawSubagentModel = (input as { subagent_model?: unknown } | null)?.subagent_model;
    if (clamped === requested && subagentModel.canonical === rawSubagentModel) {
      return { result: true, input };
    }
    return {
      result: true,
      input: {
        ...model,
        ...(clamped === undefined ? {} : { max_concurrency: clamped }),
        ...subagentModelField,
      } satisfies CreateWorkflowInput,
    };
  }

  const found = resolveSavedWorkflow({ cwd, name: model.saved.name, scope: model.saved.scope });
  if (!found.ok) return describeResolveFailure(model.saved.name, found, cwd, model.saved.scope);

  const validated = validateWorkflowArgs(found.meta.args, model.saved.args);
  if (!validated.ok) {
    return failure(
      [
        `The arguments for saved workflow '${model.saved.name}' are not valid:`,
        ...validated.errors.map((error) => `- ${error}`),
        "",
        describeArgsDeclaration(`'${found.name}'`, found.meta.args),
      ].join("\n"),
    );
  }

  // The copy of the work was written after reading this time, and it was**The book I just read**(So there can’t be one
  // The second reading is divided with it. the definition itself is never because of one time run Modified: the model is modified by this copy
  const draft = await writeWorkflowDraft({
    cwd,
    name: model.name ?? found.name,
    source: found.source,
  });

  return {
    result: true,
    input: {
      // The name not specified when displaying the name is saved: the trans-session sheet raised run So it is still known which workflow is, and not
      // A Nude runId.`readWorkflowName` There are rules to read (read) input.name)Therefore in original fate.
      name: model.name ?? found.name,
      // The script on the old desk `readWorkflowScript(raw.script)` therefore
      // **building on** in fate —
      // Not compatible treatment.
      script: found.script,
      saved: {
        name: found.name,
        args: validated.args,
        path: found.path,
        scope: found.scope,
        // When the draft cannot be written the whole field is absent (to make the most possible), the model is followed by returning to the old document.
        ...(draft === undefined ? {} : { draft: draft.path }),
      },
      // Copy by byte is carried out with metadata blocks, so the diagnosed file line is going to go over the blocks that lines.
      ...(found.bodyLineOffset === 0 ? {} : { script_line_offset: found.bodyLineOffset }),
      ...(requested === undefined
        ? {}
        : { max_concurrency: clampWorkflowMaxConcurrency(requested, ceiling) }),
      // saved The branch is a new entrance from a zero-track, so each top field must be named here once, otherwise it will be
      // The silence is lost — “only in saved losing on the road is the
      // hardest type of failure to find.
      ...subagentModelField,
    } satisfies CreateWorkflowInput,
  };
}

/**
 * `path` the source of unification.
 *
 * Not to write draft: the file is already a working copy, and another copy will only make the model the next time doesn’t know which one to change.
 *
 * Files with metadata blocks are analyzed according to the stored definition,`args` Press the statement in the block (default values combined); no block of the entire file
 * This is a script, and it is now `args` it is wrong — no declaration
 * that can validate them, the silence losing will make the caller think
 * the parameters have entered into force.
 */
async function resolvePathSource(
  model: CreateWorkflowInput,
  inputPath: string,
  cwd: string,
  extraFields: { max_concurrency?: number; subagent_model?: string },
): Promise<ToolInputResolutionResult> {
  const read = await readWorkflowScriptFile({ cwd, inputPath });
  if (!read.ok) return failure(read.message);
  const file = read.file;

  if (file.meta === undefined && model.args !== undefined) {
    return failure(
      `The workflow script file ${file.described} declares no arguments (it has no \`/* orvlet-workflow\` metadata block), so it takes none. Drop \`args\`, or add a block declaring them.`,
    );
  }

  const validated = validateWorkflowArgs(file.meta?.args, model.args);
  if (!validated.ok) {
    return failure(
      [
        `The arguments for the workflow script file ${file.described} are not valid:`,
        ...validated.errors.map((error) => `- ${error}`),
        "",
        describeArgsDeclaration(file.described, file.meta?.args),
      ].join("\n"),
    );
  }

  return {
    result: true,
    input: {
      // and saved Branch is the same discipline: here is a new entry from zero-touch, each top field must be named once.
      ...(model.name === undefined ? {} : { name: model.name }),
      script: file.script,
      path: file.path,
      // Declaration of the free time `{}`; Not to create a shell key, with the internal run The “no real sign” keeps the same shape.
      ...(Object.keys(validated.args).length === 0 ? {} : { args: validated.args }),
      ...(file.bodyLineOffset === 0 ? {} : { script_line_offset: file.bodyLineOffset }),
      ...extraFields,
    } satisfies CreateWorkflowInput,
  };
}

/**
 * Analysis of failure. when not found**List the actual available names**(Domain labels: The most useful model is to guess a name wrong
 * The next step of information is the correct set, otherwise it will only guess once again.
 *
 * Missing file errors distinguish whether a scope was specified or missing entirely.
 * The names in the file are listed so that the model can see if the one it wants is in another file.
 */
function describeResolveFailure(
  name: string,
  found: Exclude<ReturnType<typeof resolveSavedWorkflow>, { ok: true }>,
  cwd: string,
  scope: SavedWorkflowScope | undefined,
): ToolHandlerFailure {
  if (found.reason === "invalid_name") {
    return failure(`'${name}' is not a usable workflow name: ${found.detail}`);
  }
  if (found.reason === "parse_error") {
    return failure(
      [
        `The saved workflow '${name}' at ${found.path} could not be read: ${found.detail}`,
        "",
        "Its metadata block is malformed — most likely hand-edited. Fix the file, or save the workflow again.",
      ].join("\n"),
    );
  }
  if (found.reason === "read_error") {
    return failure(
      `The saved workflow '${name}' at ${found.path} could not be read: ${found.detail}`,
    );
  }

  const headline =
    scope === undefined
      ? `No saved workflow named '${name}' in this project or globally.`
      : `No ${scope} workflow named '${name}'.`;
  return failure(`${headline}\n\n${describeAvailableWorkflows(cwd)}`);
}

/**
 * The two files are actually available names, each with the action field labels. direct scratching each (not covered), so that the project archive is covered
 * The general definition is also on the list — the model is aware that
 * it should be determined `scope: "global"`.
 */
function describeAvailableWorkflows(cwd: string): string {
  const project = listSavedWorkflows({ cwd, scope: "project" }).entries;
  const global = listSavedWorkflows({ cwd, scope: "global" }).entries;
  const tagged = [
    ...project.map((entry) => `${entry.name} (project)`),
    ...global.map((entry) => `${entry.name} (global)`),
  ];
  if (tagged.length === 0) {
    return "There are no saved workflows yet, in this project or globally. Use SaveWorkflow to create one, or pass an inline `script` instead.";
  }
  return `Available saved workflows: ${tagged.join(", ")}. Use ListSavedWorkflows for their descriptions.`;
}

/** The compact replica of the parameter statement, accompanied by the parameter trial failure, so that the model can be changed once instead of guessing another round. */
function describeArgsDeclaration(
  label: string,
  args: SavedWorkflowArgsDeclaration | undefined,
): string {
  const declared = Object.entries(args ?? {});
  if (declared.length === 0) return `${label} declares no arguments.`;
  return [
    `${label} declares:`,
    ...declared.map(([key, spec]) => {
      const notes = [
        spec.type,
        spec.required === true ? "required" : "optional",
        spec.default === undefined ? undefined : `default ${JSON.stringify(spec.default)}`,
      ].filter((note) => note !== undefined);
      return `- ${key} (${notes.join(", ")})${spec.description === undefined ? "" : `: ${spec.description}`}`;
    }),
  ].join("\n");
}
