// ============================================================
// SaveWorkflow Tool Handler
// ============================================================
// Save a dwf screenshot along with metadata as reusable definitions stored in a project.
//
// The form is intentionally similar to CreateWorkflow because, to the model, they are two sides of the same thing:
//   1. First, use the **same** inspector to compile the script → return diagnostics directly, don't pop up a window, don't fail. Let the user approve
//      A piece of uncompiled code can only be interrupted by a decision that produces no effect; the agent repeats its mistake
//      (same note as create-workflow.ts).
//   2. cleaned → confirmation dialog. Writing files into the user's repository is an irreversible outward action; always ask first.
//   3. Allow → to fall.
//
// and the key difference from CreateWorkflow is **the confirmation window's question**: there it asks "whether to spend the money required to run this code",
// Here it asks "whether to keep this code in the repository for possible future execution by others". The reply addresses the fact — the point,
// data, and **whether this time is new or an overwrite** — by `resolveInput` in this tool, and this tool is the
// intentionally **not carrying any display**: the input channel is not transmitted for each client schema, and display on
// The new fields the old client cannot read, and will even make the whole load fail — see tool-result-metadata.ts's
// Field pool comment. New Desktop passes `toolName` when rendering the rich confirm block, covering whether the `overwrite` field is present or not;
// The old desk and legacy v3 get general authority advice + complete
// entrance JSON — low but the content is complete.

import { basename, join } from "node:path";
import { realParentOf } from "@orvlet/shared/command-sandbox-spawn";
import {
  SAVE_WORKFLOW_SENTINEL_IN_SCRIPT_ERROR,
  SAVE_WORKFLOW_SOURCE_ERROR,
  SAVE_WORKFLOW_TOOL_NAME,
  SAVED_WORKFLOW_MAX_NAME_CHARS,
  SaveWorkflowInputJsonSchema,
  SaveWorkflowInputSchema,
  SaveWorkflowOutputJsonSchema,
  SaveWorkflowOutputSchema,
  isValidSavedWorkflowName,
  type ModelMessageContent,
  type SaveWorkflowInput,
  type SaveWorkflowOutput,
  type SavedWorkflowMeta,
} from "@orvlet/contracts";
import type {
  ToolApprovalGate,
  ToolEntry,
  ToolHandler,
  ToolInputResolutionResult,
  ToolInputValidationResult,
} from "../types.js";
import { SAVE_WORKFLOW_TOOL_DESCRIPTION } from "./save-workflow-description.js";
import {
  SAVED_WORKFLOW_SENTINEL,
  findSavedWorkflowShadowing,
  savedWorkflowExists,
  savedWorkflowPath,
  savedWorkflowRoot,
  saveSavedWorkflow,
} from "./saved-workflows/index.js";
import { readWorkflowScriptFile } from "./workflow-path-source.js";
import { analyzeScript } from "./workflow-script-analysis.js";

const SAVE_WORKFLOW_TIMEOUT_MS = 15_000;
const SAVE_WORKFLOW_MODEL_BYTES = 24_000;
const SAVE_WORKFLOW_FAILURE_CODE = 400;

const DIAGNOSTICS_NOT_SAVED_NOTE =
  "NOTE: Nothing was saved — fix the errors above and call the tool again.";

/** Metadata View: Three fields entered together frontmatter The object to write. */
function toMeta(parsed: SaveWorkflowInput): SavedWorkflowMeta {
  return {
    description: parsed.description,
    ...(parsed.whenToUse === undefined ? {} : { whenToUse: parsed.whenToUse }),
    ...(parsed.args === undefined ? {} : { args: parsed.args }),
  };
}

/**
 * The model of the language test, in hook before the receipt.
 *
 * with self frontmatter The script is rejected by business failure, and**not to do**"Intelligent merger: after merger
 * The model does not distinguish itself description which of the documents is in force, and encode The identity (in the document)
 * Always only one frontmatter There is no guardian.
 */
function validateSaveWorkflowInput(input: unknown): ToolInputValidationResult {
  const parsed = SaveWorkflowInputSchema.safeParse(input);
  if (!parsed.success) return { result: true };

  if (!isValidSavedWorkflowName(parsed.data.name)) {
    return {
      result: false,
      errorCode: SAVE_WORKFLOW_FAILURE_CODE,
      message: `'${parsed.data.name}' is not a usable workflow name: names may only contain letters, digits, '.', '-' and '_', and must be 1-${SAVED_WORKFLOW_MAX_NAME_CHARS} characters.`,
    };
  }

  const hasScript = parsed.data.script !== undefined;
  const hasScriptPath = parsed.data.script_path !== undefined;
  if (hasScript === hasScriptPath) {
    return {
      result: false,
      errorCode: SAVE_WORKFLOW_FAILURE_CODE,
      message: SAVE_WORKFLOW_SOURCE_ERROR,
    };
  }

  // with self frontmatter Examination is just right**The Union**The original text was established:`script_path` It is often a copy from the preservation definition
  // The draft, it had a block, and `resolveInput` The block will be lost. to it the main use of the error equals the prohibition of this path.
  if (parsed.data.script?.trimStart().startsWith(SAVED_WORKFLOW_SENTINEL) === true) {
    return {
      result: false,
      errorCode: SAVE_WORKFLOW_FAILURE_CODE,
      message: SAVE_WORKFLOW_SENTINEL_IN_SCRIPT_ERROR,
    };
  }

  return { result: true };
}

/**
 * Unification: fill down the point, cover judgment and cover facts into the shell.
 *
 * These facts are the key contents of the decision-making of the confirmation window (approval one-cover) = Agree to lose that piece on the disk; covering the tip = Tell Users
 * whether another same-named file shadows this definition in the project), use**entered**rather than display, The entrance to each
 * client, no version schema the transmission — the old desk and legacy
 * v3 it also has the full content, and display on
 * The new fields they can’t read, and will even let the whole load test.
 *
 * The field of action is no longer filled: it is the model must filled field, here it is only based on it `path` / `overwrite` / `shadowing`.
 */
/** The real destination of `path` (its folder resolved, the name appended), or `path` itself. */
async function resolvedDestination(path: string): Promise<string> {
  try {
    return join(await realParentOf(path), basename(path));
  } catch {
    return path;
  }
}

async function resolveSaveWorkflowInput(
  input: unknown,
  cwd: string,
): Promise<ToolInputResolutionResult> {
  const parsed = SaveWorkflowInputSchema.safeParse(input);
  if (!parsed.success) return { result: true, input };

  // `script_path` First read the original text: confirm the window to show the set of bytes that will be dissolved, and the window is in handler before .
  // The block was lost (only left the text) — the metadata is calculated
  // by the field called this time, that is what the user approves.
  let script = parsed.data.script;
  if (parsed.data.script_path !== undefined) {
    const read = await readWorkflowScriptFile({ cwd, inputPath: parsed.data.script_path });
    if (!read.ok) {
      return { result: false, errorCode: SAVE_WORKFLOW_FAILURE_CODE, message: read.message };
    }
    script = read.file.script;
  }

  const { scope, name } = parsed.data;
  const shadowing = findSavedWorkflowShadowing({ cwd, name, scope });
  return {
    result: true,
    input: {
      ...parsed.data,
      ...(script === undefined ? {} : { script }),
      // The destination as it resolves now, so the confirmation shows where the file really lands.
      path: await resolvedDestination(savedWorkflowPath(savedWorkflowRoot(cwd, scope), name)),
      overwrite: savedWorkflowExists({ cwd, name, scope }),
      // Untold the key when not the same name: one undefined A noise field will be hanged for each storage.
      ...(shadowing === undefined ? {} : { shadowing }),
    } satisfies SaveWorkflowInput,
  };
}

const saveWorkflowHandler: ToolHandler = async (input, context) => {
  const parsed = SaveWorkflowInputSchema.parse(input) as SaveWorkflowInput;
  const cwd = context.workingDirectory ?? ".";
  const scope = parsed.scope;
  // The point is filled by the unification; the absence may only be someone overlooked executor The cycle of life, at this time, is counted once again, not collapsing.
  const path = parsed.path ?? savedWorkflowPath(savedWorkflowRoot(cwd, scope), parsed.name);
  const script = parsed.script;
  if (script === undefined) {
    // Not to: validateInput Stop “two don’t give” resolveInput sets `script_path` Read to `script`.
    // It really happened that someone turned around executor The life cycle is better than the silent storage of an empty file.
    throw new Error("SaveWorkflow handler received input without a resolved script");
  }

  const { diagnostics, ok } = analyzeScript(script);
  if (!ok) {
    return {
      name: parsed.name,
      scope,
      path,
      diagnostics,
      ok,
      response: [
        "The workflow script has errors:",
        ...diagnostics.map(
          (diagnostic) => `L${diagnostic.line}:C${diagnostic.column} ${diagnostic.message}`,
        ),
        "",
        DIAGNOSTICS_NOT_SAVED_NOTE,
      ].join("\n"),
    } satisfies SaveWorkflowOutput;
  }

  // Writing failure (read-only mount, missions) to pop up as a tool failed: never swallow a successful output reporting a path, but not a single one
  // This will allow the model to tell the user"has been preserved".
  //
  // `overwritten` by**The moment of writing**Receive, not to read that `overwrite`: The one entering is given
  // Confirm the window and hook look at the fact, and hook can be written
  // in — to make it change after the discharge will put a display field
  // Become a behavior connection.
  const written = await saveSavedWorkflow({
    cwd,
    name: parsed.name,
    meta: toMeta(parsed),
    script,
    scope,
  });

  const isGlobal = written.scope === "global";
  return {
    name: parsed.name,
    scope: written.scope,
    path: written.path,
    diagnostics,
    ok,
    overwritten: written.overwritten,
    response: [
      written.overwritten
        ? isGlobal
          ? `Replaced the saved global workflow '${parsed.name}' at ${written.path}.`
          : `Replaced the saved workflow '${parsed.name}' at ${written.path}.`
        : isGlobal
          ? `Saved global workflow '${parsed.name}' to ${written.path}.`
          : `Saved the workflow '${parsed.name}' to ${written.path}.`,
      `Run it with CreateWorkflow using \`saved: { name: "${parsed.name}" }\`.`,
    ].join(" "),
  } satisfies SaveWorkflowOutput;
};

/**
 * judgment"Write this script into the warehouse"It is not worth interrupting the user.
 *
 * **not carrying display**: confirm the window to show everything —
 * screenshots, metadata, downpoint, is covered — they are already unified
 * The new table is in `toolName === "SaveWorkflow"` Read in rendering rich confirmed blocks, old desk and legacy v3
 * Get with full entry the general authorization indication: low but the content is complete, and in**all**The version is formed
 * display Add a new kind Only the new client can read (see) tool-result-metadata.ts of the note).
 *
 * The script that you can’t make up is just for release handler: It will return to diagnosis and will not fall down, and without something to be judged, there should be no window.
 */
function prepareSaveWorkflowApproval(input: unknown): ToolApprovalGate {
  const parsed = SaveWorkflowInputSchema.safeParse(input);
  // After the unification `script` The absence is that someone has circumvented the cycle of life, and at this time it is released handler Reporting a mistake.
  if (!parsed.success || parsed.data.script === undefined) return { gate: "proceed" };
  return analyzeScript(parsed.data.script).ok ? { gate: "ask" } : { gate: "proceed" };
}

function formatSaveWorkflowModelContent(output: unknown): ModelMessageContent {
  const parsed = SaveWorkflowOutputSchema.safeParse(output);
  if (!parsed.success) return "SaveWorkflow returned an invalid result.";
  return parsed.data.response;
}

export const saveWorkflowToolEntry: ToolEntry = {
  capability:
    "Typecheck a dynamic-workflow script and, once confirmed, save it into the project as a reusable definition",
  metadata: {
    name: SAVE_WORKFLOW_TOOL_NAME,
    description: SAVE_WORKFLOW_TOOL_DESCRIPTION,
    readOnly: false,
    // Covering an already defined will lose that piece on the disk, but confirming the window will first clarify this; and Write The archive.
    destructive: false,
    concurrentSafe: false,
    timeoutMs: SAVE_WORKFLOW_TIMEOUT_MS,
    maxOutputBytes: SAVE_WORKFLOW_MODEL_BYTES,
    // It is a document in the project, and Write/Edit the same area of action.
    sideEffectScope: "workspace",
    riskLevel: "medium",
    needsApproval: true,
  },
  handler: saveWorkflowHandler,
  validateInput: (input) => validateSaveWorkflowInput(input),
  // Enter the point of departure and cover: Confirm the window and hook Reading is the same fact and is visible for all client versions.
  resolvedHookInput: { requiredSource: "script", editableFields: ["description", "whenToUse"] },
  resolveInput: (input, context) =>
    resolveSaveWorkflowInput(input, context.workingDirectory ?? "."),
  prepareApproval: prepareSaveWorkflowApproval,
  inputSchema: SaveWorkflowInputJsonSchema,
  outputSchema: SaveWorkflowOutputJsonSchema,
  runtimeInputSchema: SaveWorkflowInputSchema,
  runtimeOutputSchema: SaveWorkflowOutputSchema,
  formatModelContent: formatSaveWorkflowModelContent,
  permission: {
    permission: "saveWorkflow",
    // Diagnostic, not user-oriented: confirm the window itself rendering the localized title.
    reason: "saveWorkflow.confirmation: user must confirm writing the workflow into the project",
    riskLevel: "medium",
    sideEffectScope: "workspace",
    needsApproval: true,
    patternSources: ["toolName"],
    alwaysAllowPatternSources: ["toolName"],
    denyPriority: "beforeAsk",
    // and CreateWorkflow Co-archive: Things written in the warehouse will be submitted, seen by others, and later run again,
    // Any permission model (including yolo / plan)Ask them first.
    alwaysAsk: true,
    // Each call is written in different files with different content, the permanent project rules don’t remember"This time the decision",
    // This confirmation will only be permanently closed.
    askOptions: { allowAlways: false },
  },
  resultBudget: {
    maxInlineBytes: SAVE_WORKFLOW_MODEL_BYTES,
    maxModelBytes: SAVE_WORKFLOW_MODEL_BYTES,
    strategy: "truncate",
    preview: {
      maxBytes: SAVE_WORKFLOW_MODEL_BYTES,
      direction: "head",
    },
  },
  timeout: {
    defaultMs: SAVE_WORKFLOW_TIMEOUT_MS,
    maxMs: SAVE_WORKFLOW_TIMEOUT_MS,
    allowCallOverride: false,
  },
  cancellation: {
    supported: false,
    cleanup: "none",
    userVisibleMessage: "SaveWorkflow typechecks and writes synchronously and cannot be cancelled",
  },
  trace: {
    required: true,
    propagateToAdapters: true,
    recordInput: "summary",
    recordOutput: "summary",
  },
};
