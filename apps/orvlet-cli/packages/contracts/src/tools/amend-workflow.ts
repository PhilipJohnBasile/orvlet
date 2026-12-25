// ============================================================
// AmendWorkflow Tool - revise a run: stop it if it is still going, import its finished work, start the revision
// ============================================================
//
// And CreateWorkflow: the reason for dividing into two tools: amending is **another action, another card** — the model is not starting anything
// And when amending, the user is looking at what, and the predecessor may still be running. Both share the same output shape, so the executor of
// Tracking it back, the `backgrounded` contract and the display payload are one and the same.

import { z } from "zod";
import { contractInteger } from "../schema-integer.js";
import { lazyToolJsonSchema } from "./json-schema.js";
import {
  WORKFLOW_RUN_LIFECYCLE_STATUSES,
  WORKFLOW_RUN_STOP_REASONS,
} from "./list-workflow-runs.js";

export const AMEND_WORKFLOW_TOOL_NAME = "AmendWorkflow";

/**
 * "Amend the script accordingly." sits in the same position and sounds the same as `CREATE_WORKFLOW_SOURCE_ERROR`;
 * unlike it, the two are not given here **legally** — it is "the script from the predecessor."
 */
export const AMEND_WORKFLOW_SOURCE_ERROR =
  "Provide at most one revised script: `path` for the script file you edited (the usual form), or `script` for the whole revised script inline. Passing both is ambiguous; omit both to keep the predecessor's script unchanged.";

/**
 * Only `run_id` comes from the model; the rest of the fields are filled by the same rules: **remove the predecessor**. `predecessor` is not here — that is
 * resolveInput's fill-back (below); the model's JSON schema should not list it.
 */
const AmendWorkflowModelInputSchema = z.object({
  run_id: z
    .string()
    .min(1)
    .describe(
      "ID of the run to amend — from CreateWorkflow's or AmendWorkflow's result, a notification, GetWorkflowRun or ListWorkflowRuns. Any run of this project qualifies, settled or still running; a running run is stopped and superseded by the new one.",
    ),
  /**
   * Both `script` and `path` omitted = use the snapshot from the predecessor's archive:
   * there is no need to copy a several-thousand-token script again; the two share one lifecycle — `resolveInput` reads the predecessor's
   * script, fills and overwrites `predecessor.script_inherited`; after the hook, the confirmation window and the handler all face the same
   * snapshot. When a run schema omits them, that must be accepted: after the hook rewrites, call-runner will validate twice against the model's original shape.
   */
  script: z
    .string()
    .min(1)
    .optional()
    .describe(
      "The WHOLE revised workflow script, inline, written against the same facade as CreateWorkflow. Provide this OR `path`, never both — `path` is the usual form. OMIT both to keep the predecessor's script unchanged and change only the settings (max_concurrency, subagent_model, name). Named subagents whose asks you left byte-identical settle from the predecessor's recorded results at zero token cost; the first changed or new ask runs live, and from that point everything runs live.",
    ),
  /**
   * Amended normal source: the predecessor's script file changed on a line,
   * the same path comes back. It is still accepted, but the whole script will be streamed again — that is the saving.
   */
  path: z
    .string()
    .min(1)
    .optional()
    .describe(
      "The revised script's file, relative to the working directory or absolute — usually the predecessor's own script file, which the errored notification and GetWorkflowRun name. Provide this OR `script`, never both; omit both when the script is not changing. Edit that file in place and pass the same path back: a revision then costs one Edit instead of a second copy of the whole script. Submitting a file whose bytes are unchanged is refused (`script_unchanged`) unless the call also changes `max_concurrency` or `subagent_model`.",
    ),
  name: z
    .string()
    .min(1)
    .optional()
    .describe("Optional display label for the new run. Defaults to the predecessor's name."),
  /**
   * Third point: omitted = inherit from the predecessor,
   * `null` = remove (return to the ceiling), number = set (to the roof below the roof). The three modes live only in `resolveInput`: there it
   * becomes a number or is absent, and the value the confirmation window and handler read is the value that takes effect; the schema keeps `nullable`
   * because after the hook rewrites, call-runner validates the model's original shape a second time.
   */
  max_concurrency: contractInteger()
    .positive()
    .nullable()
    .optional()
    .describe(
      "Upper bound on how many subagents work at the same time in the new run. Three states: OMIT the field to keep the predecessor's limit; pass null to remove that limit (run at this machine's default); pass a number to set one. Set a number ONLY when the user asks to limit parallelism — never on your own initiative and never in response to provider rate limits or errors, which the runtime already adapts to. A value above what this machine allows is lowered to that maximum.",
    ),
  /**
   * Thirdly, the same rules as `max_concurrency`:
   * omitted = for the first time during the run (`resolveInput` fills it back and **re-parses once**, to allow a
   * model that has since been removed to fail, rather than tracing back to the first sub-agent's start), `null` = clear (back to the session model),
   * string = ...; the three live only in `resolveInput`: a standard-shaped string or an absence.
   */
  subagent_model: z
    .string()
    .trim()
    .min(1)
    .nullable()
    .optional()
    .describe(
      "Model for the workflow's subagents in the new run, as `providerId/modelId` or a bare model id (optionally `$reasoningLevel`). Set it ONLY when the user asks for the subagents to run on a specific model; pass the name the user used, and if the tool answers that it cannot resolve it, pick from the listed ids or call ListModels. The main agent (you) keeps the session model regardless. Three states: OMIT to keep the predecessor's choice; null to return to the session model; a string to set one.",
    ),
});

/**
 * The first fact of `resolveInput` (the "first facts", step 2).
 *
 * Permissions (this session's run without confirmation) and the confirmation window ("It's still running, it's going to be stopped") read it, and both are
 * before the handler and must stay in sync — so `resolveInput` (the only point in the whole process that reads the port) is placed at the gate, and
 * normalization **unconditionally overwrites**: the model faking it has no effect (saved.path, same precedent).
 */
export const AmendWorkflowPredecessorSchema = z
  .object({
    name: z.string().min(1).optional(),
    status: z.enum(WORKFLOW_RUN_LIFECYCLE_STATUSES),
    stop_reason: z.enum(WORKFLOW_RUN_STOP_REASONS).optional(),
    owned_by_this_session: z.boolean(),
    /**
     * This call has no `script` or `path`; the entry `script` is read from the pre-drive artifact by `resolveInput`. Only a value of "present is true":
     * The confirmation window is lineage "The script does not change." The handler accordingly replaces it with the "long-use" document whose first phrase of diagnosis is
     * overwritten unconditionally, making the model falsified and ineffective.
     */
    script_inherited: z.literal(true).optional(),
  })
  .strict();

export type AmendWorkflowPredecessor = z.infer<typeof AmendWorkflowPredecessorSchema>;

/**
 * Input when running: the keys facing the model + the filled-back `predecessor` and `script_line_offset`. `.strict()`:
 * legacy text like `resume_from` is also visible here.
 */
export const AmendWorkflowInputSchema = AmendWorkflowModelInputSchema.extend({
  predecessor: AmendWorkflowPredecessorSchema.optional(),
  /**
   * Original → transfer document: `path` carries a document starting with `/* orvlet-workflow` that is non-empty, and `predecessor`
   * is the same; these are analysis results, not fillable parameters, so the model JSON schema does not list them.
   */
  script_line_offset: contractInteger().nonnegative().optional(),
}).strict();

export type AmendWorkflowInput = z.infer<typeof AmendWorkflowInputSchema>;

/** Delivered to the model JSON schema: Not included `predecessor`, Not included `script_line_offset`. */
export const AmendWorkflowInputJsonSchema = lazyToolJsonSchema(
  AmendWorkflowModelInputSchema.strict(),
);
