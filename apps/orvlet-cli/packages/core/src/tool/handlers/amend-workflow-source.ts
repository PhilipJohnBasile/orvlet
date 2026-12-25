// ============================================================
// AmendWorkflow - Which script does this modify?
// ============================================================
//
// The script can come from three sources, all mapped to the same set of fields: `path` (normal: the script file changed on the site), `script` (the whole script,
// When neither is given (the one along the preceding archive), resolveInput (amend-workflow-resolve.ts) separates them
// Same reasons as `create-workflow-source.ts`: this is where **the world is read** (screenshot file, the script of the preceding archive),
// handler is where **the world is changed**; because the two are mixed together, the next person will naturally read the screen again in the handler and check the window
// It is no longer the part that will be implemented.

import {
  AMEND_WORKFLOW_SOURCE_ERROR,
  AmendWorkflowInputSchema,
  type AmendWorkflowInput,
  type DynamicWorkflowRunPort,
} from "@orvlet/contracts";
import type { ToolHandlerFailure } from "../types.js";
import { readWorkflowScriptFile } from "./workflow-path-source.js";

/**
 * Local failure code table. The number is only a log point (the executor projects it to `code: "N"`); the key is the message prefix;
 * `run_not_found` repeats the same key as the internal tables' code (the "run" of the three tools does not mean the same thing).
 * codes 2-10 are only for the local publisher (1/2); ResumeWorkflowRun (11-15); the ranges do not collide.
 */
export const AMEND_WORKFLOW_ERROR_CODE = {
  AMEND_UNAVAILABLE: 21,
  MISSING_BOUNDARIES: 22,
  SUBAGENT_MODEL: 23,
  SCRIPT_UNCHANGED: 24,
  SCRIPT_FILE: 25,
  SCRIPT_UNAVAILABLE: 26,
} as const;

/** The error code for the entry-level violation (both sources are given), the same 400 as `CreateWorkflow`. */
const AMEND_WORKFLOW_INPUT_FAILURE_CODE = 400;

/**
 * Modified script **at least one**, only for input issued by the model (this reason is `validateCreateWorkflowSource`: after normalization
 * both `script` and `path` are invalid; neither is a violation — it is
 * "the script along the preceding."
 */
export function validateAmendWorkflowSource(input: unknown): { result: true } | ToolHandlerFailure {
  const parsed = AmendWorkflowInputSchema.safeParse(input);
  if (!parsed.success) return { result: true };
  if (parsed.data.script !== undefined && parsed.data.path !== undefined) {
    return {
      result: false,
      errorCode: AMEND_WORKFLOW_INPUT_FAILURE_CODE,
      message: AMEND_WORKFLOW_SOURCE_ERROR,
    };
  }
  return { result: true };
}

/**
 * Both sources are missing, and there is no followable script. The two
 * reasons share the same distinguishing key: the next step for the model
 * is the same — provide the script.
 *
 *   - `record`: There is no script in the preceding run's record (the script was dropped before the run);
 *   - `host`: local session has no run port, or the port does not include `getScript` (old host).
 */
export function scriptUnavailableFailure(
  runId: string,
  cause: "record" | "host",
): ToolHandlerFailure {
  const why =
    cause === "record"
      ? `run ${runId} has no stored script to keep (it predates script persistence)`
      : `this host cannot read run ${runId}'s stored script`;
  return {
    result: false,
    errorCode: AMEND_WORKFLOW_ERROR_CODE.SCRIPT_UNAVAILABLE,
    message: `workflow_amend_script_unavailable: ${why}, so the script cannot be omitted here — pass the whole script as \`script\`, or its file as \`path\`. Nothing was stopped or created.`,
  };
}

/** The unified script fields (the three sources are identical); the extra model-facing view should consult the doc text for "whether followed". */
type AmendScriptResolution =
  | {
      result: true;
      fields: { script: string; path?: string; script_line_offset?: number };
      described?: string;
      inherited: boolean;
    }
  | ToolHandlerFailure;

/**
 * The three sources map to the same set of fields.
 *
 *   - `path`: read the file. When the metadata block is removed and **the
 *     statement is ignored** — the repair is not a repair run
 *     (the fact is, the journal goes), so there is nothing to test here; the block must still be cut, otherwise it is treated as part of the script
 *     and goes to the compiler.
 *   - `script`: as well.
 *   - It is the first part of the port's archive restore; the same part of the document is re-read by resolveInput and not
 *     by the handler: confirm the script that the window will display and run; the project's hook rules should match it, and both match
 *     the handler. An empty line and absence are equivalent — under a
 *     `.min(1)` schema there are no scripts. Scripts are still available
 *     in the repo ({@link resolveKeptScriptFile}): if the script file is still byte-for-byte unchanged, the new run continues to
 *     remember it; otherwise `path` is absent and the handler writes a new draft per the rule "scripts are not from documents".
 *
 * When `port` is absent (non-linked host), the first two items apply as usual; the third is unused and fails in place.
 */
export async function resolveAmendScript(options: {
  model: AmendWorkflowInput;
  cwd: string;
  port: DynamicWorkflowRunPort | undefined;
  /** Screenshot files from the preceding run (absolute path); used to recognize the script when running it. */
  predecessorScriptPath: string | undefined;
}): Promise<AmendScriptResolution> {
  const { model, cwd, port } = options;
  if (model.path !== undefined) {
    const read = await readWorkflowScriptFile({ cwd, inputPath: model.path });
    if (!read.ok) {
      return {
        result: false,
        errorCode: AMEND_WORKFLOW_ERROR_CODE.SCRIPT_FILE,
        message: `workflow_script_file_unreadable: ${read.message} Nothing was stopped or created.`,
      };
    }
    return {
      result: true,
      inherited: false,
      described: read.file.described,
      fields: {
        script: read.file.script,
        path: read.file.path,
        ...(read.file.bodyLineOffset === 0 ? {} : { script_line_offset: read.file.bodyLineOffset }),
      },
    };
  }
  if (model.script !== undefined) {
    return { result: true, inherited: false, fields: { script: model.script } };
  }
  if (port === undefined || typeof port.getScript !== "function") {
    return scriptUnavailableFailure(model.run_id, "host");
  }
  const stored = await port.getScript(model.run_id);
  if (stored === undefined || stored.length === 0) {
    return scriptUnavailableFailure(model.run_id, "record");
  }
  const kept = await resolveKeptScriptFile({
    cwd,
    scriptPath: options.predecessorScriptPath,
    script: stored,
  });
  return {
    result: true,
    inherited: true,
    ...(kept === undefined ? {} : { described: kept.described }),
    fields: {
      script: stored,
      ...(kept === undefined
        ? {}
        : {
            path: kept.path,
            ...(kept.lineOffset === 0 ? {} : { script_line_offset: kept.lineOffset }),
          }),
    },
  };
}

/**
 * Screenshots Recognition: Screenshot files under the front drive if**at this moment**
 * It is the new book that is still in use, new run continue to record
 * this document — the script has not changed, the document has not
 * changed; it is new run of
 * Screenshot file, the model the next editing is still going to edit it GUI"Share this article.
 *
 * Anywhere that is not correct (the front drive has not recorded the file, the file is missing, not read, or has been changed) is returned `undefined`: Calling for photo
 * "Not from the script of the file” write a new draft. Never write a
 * content that is no longer the script of a new file run on — it will
 * give
 * Diagnostic line numbers and target file references point to corresponding script sections.
 */
export async function resolveKeptScriptFile(options: {
  cwd: string;
  scriptPath: string | undefined;
  script: string;
}): Promise<{ path: string; described: string; lineOffset: number } | undefined> {
  if (options.scriptPath === undefined) return undefined;
  const read = await readWorkflowScriptFile({ cwd: options.cwd, inputPath: options.scriptPath });
  if (!read.ok || read.file.script !== options.script) return undefined;
  return {
    path: read.file.path,
    described: read.file.described,
    lineOffset: read.file.bodyLineOffset,
  };
}

/**
 * "The document has not been modified.”
 *
 * Just right**The model is given** `path` This network is to be captured**Forgotten to edit**, And put the script again, or say clearly, “The script does not move.”
 * (The two sources are ignored) not that mistake. And only when this
 * call is not changed — at the same time established `max_concurrency`
 * or `subagent_model` The amendment has its own meaning and the script is not moving`null` It’s a “one time” – it’s one time
 * to clearly dismantle).
 *
 * `getScript` Being an optional member of the port, the absence is going through this pre-examination: it is convenient, not the door of accuracy.
 */
export async function refuseUnchangedScript(options: {
  port: DynamicWorkflowRunPort;
  /** Models issued input (pre-unification): filled back during the use `path` It’s not a “model”. */
  model: AmendWorkflowInput;
  resolvedScript: string;
  described: string | undefined;
}): Promise<ToolHandlerFailure | undefined> {
  const { port, model, resolvedScript, described } = options;
  if (model.path === undefined) return undefined;
  if (model.max_concurrency !== undefined || model.subagent_model !== undefined) return undefined;
  if (typeof port.getScript !== "function") return undefined;

  const previous = await port.getScript(model.run_id);
  if (previous === undefined || previous !== resolvedScript) return undefined;
  return {
    result: false,
    errorCode: AMEND_WORKFLOW_ERROR_CODE.SCRIPT_UNCHANGED,
    message: `workflow_script_unchanged: ${described ?? model.path} is byte-for-byte the script run ${model.run_id} was started with, so amending it would repeat that run exactly. Edit the file first, then call AmendWorkflow again with the same \`path\`; to change only the settings, pass them and omit \`path\`; to continue a stopped run under the same script, use ResumeWorkflowRun. Nothing was stopped or created.`,
  };
}
