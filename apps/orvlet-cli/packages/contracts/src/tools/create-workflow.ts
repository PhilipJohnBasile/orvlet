// ============================================================
// CreateWorkflow Tool - typecheck a dynamic-workflow script and start a background run
// ============================================================

import { z } from "zod";
import { contractInteger } from "../schema-integer.js";
import { lazyToolJsonSchema } from "./json-schema.js";
import { SAVED_WORKFLOW_MAX_NAME_CHARS, SavedWorkflowScopeSchema } from "./saved-workflow.js";

export const CREATE_WORKFLOW_TOOL_NAME = "CreateWorkflow";

/** The description of the "just provide an executable source" violation. It is a constant because the model is its only reader, and the same phrase appears in three places. */
export const CREATE_WORKFLOW_SOURCE_ERROR =
  "Provide exactly one workflow source: `script` for a one-off script written inline, `saved` to run a workflow saved in this project, or `path` for a script file on disk (the file a previous result named). Passing more than one, or none, is ambiguous.";

/** `args` describes the `path` source only (`saved` has its own `saved.args`; the script has no declaration). */
export const CREATE_WORKFLOW_ARGS_WITHOUT_PATH_ERROR =
  "`args` belongs to the `path` source: it carries values for the arguments a script file declares in its `/* orvlet-workflow` block. For a saved workflow pass `saved.args`; an inline `script` declares no arguments, so it takes none.";

/**
 * `saved` source: the model fills in `name`, optionally `args` and `scope` (the search scope; `path` is
 * **filled back in** by `resolveInput` after resolution, and `scope` is likewise unified into a single one, so either may be chosen).
 *
 * The input being both `script` and `saved` **at the same time** is a legal execution — which is exactly why XOR cannot be written in
 * zod (see {@link CreateWorkflowInputSchema}).
 */
export const CreateWorkflowSavedSourceSchema = z
  .object({
    name: z
      .string()
      .min(1)
      .max(SAVED_WORKFLOW_MAX_NAME_CHARS)
      .describe("Name of a workflow saved in this project or globally (see ListSavedWorkflows)."),
    args: z
      .record(z.string(), z.unknown())
      .optional()
      .describe(
        "Values for the arguments the saved workflow declares. Unknown keys and type mismatches are rejected before anything runs.",
      ),
    /** Resolution fallback: the file's landing point for saving. Not filled in by the model. */
    path: z.string().min(1).optional(),
    /**
     * Disagreement: from which to which it is workflow. There is a search order (project archive is covered by the entire archive at the same name).
     * After the unification `scope` becoming**in fate**The one, see create-workflow-source.ts.
     */
    scope: SavedWorkflowScopeSchema.optional().describe(
      "Which archive to take the workflow from. Omit to use the normal lookup order (a project workflow hides a global one with the same name).",
    ),
  })
  .strict();

export type CreateWorkflowSavedSource = z.infer<typeof CreateWorkflowSavedSourceSchema>;

/**
 * Fields the model sees when operating on `saved`, plus `draft`.
 *
 * `draft` is the **landing point** of the copy `resolveInput` writes back after filling: a saved definition is never changed by a single run — the model
 * changes a copy. It behaves the same as `AmendWorkflow.predecessor`: the facts are computed by tools and not mentioned in the model's JSON schema, so the model
 * should not think it has to fill in a path. The whole field is left absent when it is not possible (the draft is filled in as much as possible).
 */
export const CreateWorkflowResolvedSavedSourceSchema = CreateWorkflowSavedSourceSchema.extend({
  draft: z.string().min(1).optional(),
}).strict();

export type CreateWorkflowResolvedSavedSource = z.infer<
  typeof CreateWorkflowResolvedSavedSourceSchema
>;

/**
 * The executable body has three sources, and exactly one is right — but this XOR is **deliberately not written into the schema**.
 *
 * The reason is unification: `resolveInput` saves the script (or the file resolved from `path`), so the input is
 * both `script` (the one to run) and `saved` / `path` (which is the one). Were it a superRefine, it would blow up in two places
 * for this legal form — the handler's own `parse`, and the hook that calls the runner a second time after rewriting the input — and
 * **only on non-internal routes** does such a blow-up go unnoticed in production. The XOR is therefore enforced by `entry.validateInput` on
 * **model input**, which is the only place it is truly enforced. JSON schema could not express either refinement,
 * so the model relies on the field description as guidance.
 */
const CreateWorkflowModelInputSchema = z
  .object({
    name: z
      .string()
      .min(1)
      .optional()
      .describe(
        "Short display label for this run, in the user's language (\"PR review\", \"Code assessment\"). Always pass it for an inline script: it labels the run everywhere and names its draft file under .orvlet/workflow-drafts/. Defaults to the saved workflow's name when running a saved workflow.",
      ),
    script: z
      .string()
      .optional()
      .describe(
        "Full TypeScript workflow script written against the dynamic-workflow facade, inline. Provide exactly one of `script`, `saved` and `path`. An inline script is saved to a file for you, and the result names it: revise it with `path`, not by pasting the script again.",
      ),
    saved: CreateWorkflowSavedSourceSchema.optional().describe(
      "Run a workflow saved in this project or globally instead of an inline script. Provide exactly one of `script`, `saved` and `path`.",
    ),
    /**
     * The third source:
     * A script file on the disk. It is submitted inline and returned — tools write the draft and name the resulting file; next time
     * change one line and return the same path. The file's `/* orvlet-workflow` block is defined as saved (blocks are removed,
     * the script is a script, and `args` is validated according to the declaration in the block).
     */
    path: z
      .string()
      .min(1)
      .optional()
      .describe(
        "A script file on disk, relative to the working directory or absolute — normally the file a previous CreateWorkflow/AmendWorkflow result named. Provide exactly one of `script`, `saved` and `path`. Prefer this over pasting a revised script: edit the file and pass its path.",
      ),
    /**
     * `path` file declaration. `saved` has its own `saved.args` (the same set of validation rules); the inline script has no declaration,
     * so this field together with `path` are returned — `validateInput` keeps this in the model.
     */
    args: z
      .record(z.string(), z.unknown())
      .optional()
      .describe(
        "Values for the arguments a `path` file declares in its `/* orvlet-workflow` block. Only with `path`; with `saved` use `saved.args`. Unknown keys, missing required values and type mismatches are rejected before anything runs.",
      ),
    /**
     * run itself is only a floor, not a ceiling:
     * `resolveInput` clamps to `[1, the ceiling]`; make sure the window and handler see the value that will take effect. When absent, the ceiling applies.
     * Only when the user requests it is the provider limit adapted at runtime, and the model should not count on it as insurance.
     */
    max_concurrency: contractInteger()
      .positive()
      .optional()
      .describe(
        'Upper bound on how many subagents work at the same time in this run. Set it ONLY when the user asks to limit parallelism ("at most 3 at a time", "don\'t run so many at once"). Never set it on your own initiative and never in response to provider rate limits or errors — the runtime already adapts to those. A value above what this machine allows is lowered to that maximum. Omit for the default.',
      ),
    /**
     * which model this sub-agent runs on, and
     * its relationship to `max_concurrency`: the model is a free-form string, and `resolveInput` converts the model
     * to the canonical form `providerId/modelId[$reasoningLevel]` — ensuring the window and handler read the value that will take effect,
     * rather than opening the window **in advance** and returning it as a business failure. The main agent stays on the session model; so does an absent sub-agent.
     */
    subagent_model: z
      .string()
      .trim()
      .min(1)
      .optional()
      .describe(
        'Model for the workflow\'s subagents, as `providerId/modelId` or a bare model id (optionally `$reasoningLevel`). Set it ONLY when the user asks for the subagents to run on a specific model ("run the subagents on qwen3-coder:30b"). Pass the name the user used; if the tool answers that it cannot resolve it, pick from the listed ids or call ListModels. The main agent (you) keeps the session model regardless. Omit to run subagents on the session model.',
      ),
    // Repair continuation is not here: that is the job of `AmendWorkflow` (amend-workflow.ts). `.strict()` makes the legacy `resume_from` show up as a schema error,
    // Instead of being ignored by silence, it becomes a full price reversal.
  })
  .strict();

/**
 * Enter when running: the model face those fields + `resolveInput` The facts are filled.
 *
 * Replacement and `AmendWorkflow.predecessor` the same behavior — the
 * model JSON schema they are not included because they are not
 * The fillable parameters are the results of the analysis; if the model is hard filled, the unification will be unconditionally covered.
 */
export const CreateWorkflowInputSchema = CreateWorkflowModelInputSchema.extend({
  saved: CreateWorkflowResolvedSavedSourceSchema.optional(),
  /**
   * The original → Transfer of documents (`path` / `saved` The data is not zero when the document is recorded
   * Add it so that the line number can be attached directly to the file once `Edit`.
   */
  script_line_offset: contractInteger().nonnegative().optional(),
}).strict();

export type CreateWorkflowInput = z.infer<typeof CreateWorkflowInputSchema>;

/** Delivered to the model JSON schema: Not included `script_line_offset`, `saved` It does not contain `draft`. */
export const CreateWorkflowInputJsonSchema = lazyToolJsonSchema(CreateWorkflowModelInputSchema);

export const CreateWorkflowDiagnosticSchema = z
  .object({
    code: z.number(),
    column: z.number(),
    line: z.number(),
    message: z.string(),
  })
  .strict();

export type CreateWorkflowDiagnostic = z.infer<typeof CreateWorkflowDiagnosticSchema>;

// CreateWorkflow display It is independent of the model text with a limit projection: the diagnosis may be a lot, it must be at the protocol limits,
// Avoid the type of test results continuous/replayable The news extends to unlimited load.
// Diagnosed display The form is simultaneously create_workflow and eval_workflow_snippet Two of display
// payload The same (the same) TS Diagnostic form, the same length limit), so defined here rather than tool-result-metadata.ts
// — The latter is to refer to this document schema, it will be rounded
// there.
export const CREATE_WORKFLOW_DISPLAY_MAX_DIAGNOSTICS = 100;
export const CREATE_WORKFLOW_DISPLAY_MAX_MESSAGE_CHARS = 2_048;

export const createWorkflowToolResultDisplayDiagnosticSchema = z
  .object({
    line: contractInteger().nonnegative(),
    column: contractInteger().nonnegative(),
    code: contractInteger().nonnegative(),
    message: z.string().min(1).max(CREATE_WORKFLOW_DISPLAY_MAX_MESSAGE_CHARS),
  })
  .strict();

// Causality graph is display Channels with boundary projection, but directly at the border of the tool output: persistence tool
// output with real time display The cargo share the same contract, avoiding the two places to evolve different terminology.
// Loaded only GUI The real reading field: the side is
// `{from, to, back?}` A form, region / certainty / The side types remain in the analyzer. second layer
// Sub-agent oriented: Participant card for each stage + to the side;
// step Therefore, the level is no longer loaded (no readers), step / The road remains the key to the operating state and the controller.
export const CREATE_WORKFLOW_GRAPH_MAX_STEPS = 64;
export const CREATE_WORKFLOW_GRAPH_MAX_LANES = 32;
export const CREATE_WORKFLOW_GRAPH_MAX_PARTICIPANTS = 64;
export const CREATE_WORKFLOW_GRAPH_MAX_HANDOFFS = 256;
export const CREATE_WORKFLOW_GRAPH_MAX_HANDOFF_TYPES = 8;
export const CREATE_WORKFLOW_GRAPH_MAX_PHASES = 32;
export const CREATE_WORKFLOW_GRAPH_MAX_PHASE_EDGES = 128;
export const CREATE_WORKFLOW_GRAPH_MAX_ID_CHARS = 64;
export const CREATE_WORKFLOW_GRAPH_MAX_NAME_CHARS = 128;

export const CREATE_WORKFLOW_STEP_KINDS = ["ask", "world-read"] as const;

// The name is formed only when running (`` agent(`The researchers ${i + 1}`) ``)The part that the time static can get: the first hole before
// Number of words (head) after the last hole (tail). At least one of
// them was present — the analyst does not get the whole
// Fields are absent, not empty pattern.**Only transfer data**: Make it a “researcher”…"The dismissal is the decision of the rendering layer.
export const CreateWorkflowNamePatternSchema = z
  .object({
    head: z.string().min(1).max(CREATE_WORKFLOW_GRAPH_MAX_NAME_CHARS).optional(),
    tail: z.string().min(1).max(CREATE_WORKFLOW_GRAPH_MAX_NAME_CHARS).optional(),
  })
  .strict();

export type CreateWorkflowNamePattern = z.infer<typeof CreateWorkflowNamePatternSchema>;

// a step = One time to wait facade The operation ( ask / files.*). lane It is performing it actor (or
// workspace / unknown); lanes Only the recipient is may-set When it comes, it should be step It is opened on the candidate route
// A copy of each route (every band) source). repeat It distinguishes two multiplicity clues: stack (Examples of coexistence, painting) and
// serial (The instance consecutive, has been expressed by the closed wing).
// certainty / region Not to load: GUI Not to paint them.
export const CreateWorkflowStepSchema = z
  .object({
    id: z.string().min(1).max(CREATE_WORKFLOW_GRAPH_MAX_ID_CHARS),
    kind: z.enum(CREATE_WORKFLOW_STEP_KINDS),
    label: z.string().min(1).max(CREATE_WORKFLOW_GRAPH_MAX_NAME_CHARS),
    /** `label` Only get the bottom line `agent()` receiver)This is the static form of the name. */
    labelPattern: CreateWorkflowNamePatternSchema.optional(),
    line: contractInteger().positive().optional(),
    column: contractInteger().positive().optional(),
    lane: z.string().min(1).max(CREATE_WORKFLOW_GRAPH_MAX_ID_CHARS),
    lanes: z
      .array(z.string().min(1).max(CREATE_WORKFLOW_GRAPH_MAX_ID_CHARS))
      .max(CREATE_WORKFLOW_GRAPH_MAX_LANES)
      .optional(),
    /**
     * Opening the site id, only when may-set A copy of the road appears (copy) id form as `ask#2~actor#1`).
     * It is a real-time connective key: when running the instance is the site id, So bring source The card is
     * `(node.siteId === source, node.actorSiteId === lane)` The state of receipt. intentionally not engage in citation integrity
     * and accumulate — it’s aimed at the site that was copied and replaced,
     * with the picture not having this nod.
     */
    source: z.string().min(1).max(CREATE_WORKFLOW_GRAPH_MAX_ID_CHARS).optional(),
    /**
     * The author uses `phase("…")` The stage of the signing (`phase#2`, or retained `unphased`). with the picture
     * `phases` / `phaseEdges` / `exits` All of them are present (or all of them present)**each of** step All have one,
     * Division is full), or full absence (zero sign script).
     */
    phase: z.string().min(1).max(CREATE_WORKFLOW_GRAPH_MAX_ID_CHARS).optional(),
    repeat: z.enum(["stack", "serial"]).optional(),
  })
  .strict();

export type CreateWorkflowStep = z.infer<typeof CreateWorkflowStepSchema>;

// Lane = a actor (Additionally one workspace Multiple is no longer hanging on the road (when it was families →
// nesting): The road is no longer rendered, the number of family members by the participants `member` / `many` to express.
export const CreateWorkflowLaneSchema = z
  .object({
    id: z.string().min(1).max(CREATE_WORKFLOW_GRAPH_MAX_ID_CHARS),
    name: z.string().min(1).max(CREATE_WORKFLOW_GRAPH_MAX_NAME_CHARS).optional(),
    /** `name` The absence `agent()` The primary is the static shape of the template string with a hole; and `name` and the opposite. */
    namePattern: CreateWorkflowNamePatternSchema.optional(),
    line: contractInteger().positive().optional(),
    column: contractInteger().positive().optional(),
  })
  .strict();

export type CreateWorkflowLane = z.infer<typeof CreateWorkflowLaneSchema>;

// The side says only one thing: runs after. The stage side is the same
// form as the transition side. `back` signing the circle back — painting
// and others
// The side is completely the same, not marked, only the layout order (the back side does not participate in the order) and the head cycle Read it. analytics
// kind / certainty / exact Not in charge; both sides have made a unified delivery agreement.
export const CreateWorkflowEdgeSchema = z
  .object({
    from: z.string().min(1).max(CREATE_WORKFLOW_GRAPH_MAX_ID_CHARS),
    to: z.string().min(1).max(CREATE_WORKFLOW_GRAPH_MAX_ID_CHARS),
    back: z.literal(true).optional(),
  })
  .strict();

export type CreateWorkflowEdge = z.infer<typeof CreateWorkflowEdgeSchema>;

// Participants = A card on the 2nd floor of the board: in a stage on a trail step The workspace /
// Not analyzed ) fan-out Each member of the family has a letter-based basis (`member`), Unknown number one `many`
// The card represents all members. `steps` it is in this stage step —
// operating state is gathered from this, the inspector is gathering from
// this ask.
// The number order is the interconnection order (analytic device): the overlap surface from up to down, the open side from left to right, the first one is the beginner.
export const CreateWorkflowParticipantSchema = z
  .object({
    /** `${phase}:${lane}`, Members of the family `${phase}:${lane}[${index}]`. */
    id: z.string().min(1).max(CREATE_WORKFLOW_GRAPH_MAX_ID_CHARS),
    /** The stage id; Screenshots without phase `unphased`(at this time `phases` The absence). */
    phase: z.string().min(1).max(CREATE_WORKFLOW_GRAPH_MAX_ID_CHARS),
    lane: z.string().min(1).max(CREATE_WORKFLOW_GRAPH_MAX_ID_CHARS),
    steps: z
      .array(z.string().min(1).max(CREATE_WORKFLOW_GRAPH_MAX_ID_CHARS))
      .min(1)
      .max(CREATE_WORKFLOW_GRAPH_MAX_STEPS),
    member: z
      .object({
        index: contractInteger().nonnegative(),
        of: contractInteger().positive(),
      })
      .strict()
      .optional(),
    many: z.literal(true).optional(),
  })
  .strict();

export type CreateWorkflowParticipant = z.infer<typeof CreateWorkflowParticipantSchema>;

// Transmitted = Between the participants runs after (After the agreement happens-before by the card).`types` It crosses this side
// Type of product (site map) data On the side), only into the inspector, not on the flies.
export const CreateWorkflowHandoffSchema = CreateWorkflowEdgeSchema.extend({
  types: z
    .array(z.string().min(1).max(CREATE_WORKFLOW_GRAPH_MAX_NAME_CHARS))
    .min(1)
    .max(CREATE_WORKFLOW_GRAPH_MAX_HANDOFF_TYPES)
    .optional(),
}).strict();

export type CreateWorkflowHandoff = z.infer<typeof CreateWorkflowHandoffSchema>;

// Phase = The author uses `phase("…")` A group marked step. The name is the key (two points of the same name are the same stage),
// therefore `name` It is the author’s original word; the synthesized bottom stage `unphased` **none name**, Showing the name UI Localized
// (and workspace/unknown the same road). loc It is the first sign position.
export const CreateWorkflowPhaseSchema = z
  .object({
    id: z.string().min(1).max(CREATE_WORKFLOW_GRAPH_MAX_ID_CHARS),
    name: z.string().min(1).max(CREATE_WORKFLOW_GRAPH_MAX_NAME_CHARS).optional(),
    line: contractInteger().positive().optional(),
    column: contractInteger().positive().optional(),
    /**
     * The other phases **still running** when this stage is entered: their fan-out strands do not join at that time. The stage order,
     * the listed phase ids, not including itself; the entire field is absent for idle time (use the wordboard to go back).
     *
     * This is **node fact**, not edge — control is not transferred from those stages; both sides are present at the same time, so it is not
     * entered in `phaseEdges` and does not participate in the ordering (the ordering would treat it as running after and cut the real edge).
     * The reader is the time axis: it divides the neighboring phases it sets into a broken "band" and re-establishes the line orbit above the main line;
     * the side bar mini orbit paints a double line accordingly.
     */
    alongside: z
      .array(z.string().min(1).max(CREATE_WORKFLOW_GRAPH_MAX_ID_CHARS))
      .min(1)
      .max(CREATE_WORKFLOW_GRAPH_MAX_PHASES)
      .optional(),
  })
  .strict();

export type CreateWorkflowPhase = z.infer<typeof CreateWorkflowPhaseSchema>;

// The name goes along the history (it had only placed a causal picture) step The layer is the site (the key to the running state, no longer paint); the participant layer
// It is the card of each phase with the transfer (cause facts by card recipient); the phase layer is the control of the flow facts (the control of the fluid map of the phase tracker)
// is `Participant.phase` / `Participant.steps`, `Step.phase` and `exits`.
export const CreateWorkflowCausalityGraphSchema = z
  .object({
    steps: z.array(CreateWorkflowStepSchema).max(CREATE_WORKFLOW_GRAPH_MAX_STEPS),
    lanes: z.array(CreateWorkflowLaneSchema).max(CREATE_WORKFLOW_GRAPH_MAX_LANES),
    participants: z
      .array(CreateWorkflowParticipantSchema)
      .max(CREATE_WORKFLOW_GRAPH_MAX_PARTICIPANTS),
    handoffs: z.array(CreateWorkflowHandoffSchema).max(CREATE_WORKFLOW_GRAPH_MAX_HANDOFFS),
    /**
     * The phase graph, `phaseEdges`, `exits`, and `Step.phase` are **all or nothing**: a zero-sign screenshot 4
     * absence; the UI's view-switching condition is "wordboard present or not" + `truncated`).
     * — A half-phase chart will lie. A zero-member phase (marker only, no step) is also on the table: the control flow will pass through it.
     */
    phases: z.array(CreateWorkflowPhaseSchema).max(CREATE_WORKFLOW_GRAPH_MAX_PHASES).optional(),
    phaseEdges: z
      .array(CreateWorkflowEdgeSchema)
      .max(CREATE_WORKFLOW_GRAPH_MAX_PHASE_EDGES)
      .optional(),
    /**
     * The control flow can be followed to the normally completing stage (the control-flow map stage indicated by the trader) and its sink (the terminal-side source), in phase-table order.
     * The phase view reads the "Return Item" flags, so every flag on that image is control flow
     * (the script does not complete the path normally), and the group does not appear separately.
     */
    exits: z
      .array(z.string().min(1).max(CREATE_WORKFLOW_GRAPH_MAX_ID_CHARS))
      .max(CREATE_WORKFLOW_GRAPH_MAX_PHASES)
      .optional(),
    /** What is the return step Supply (data facts, down mining); scripts are missing when no return. */
    sink: z
      .array(z.string().min(1).max(CREATE_WORKFLOW_GRAPH_MAX_ID_CHARS))
      .max(CREATE_WORKFLOW_GRAPH_MAX_STEPS)
      .optional(),
    truncated: z.boolean().optional(),
  })
  .strict();

export type CreateWorkflowCausalityGraph = z.infer<typeof CreateWorkflowCausalityGraphSchema>;

/**
 * run Stage Table of Statement: Cause Table**Famous**of
 * Running state only knows the entering stage, the side bar mini orbit to paint"What are the stations in front?"You have to put this table when submitted
 * Recording to the engine `run-launched`. The two routes (`CreateWorkflow` Tools, center direct start) share this function,
 * So the same script painted the same track on two roads / No phase wording / Only synthesized `unphased` → `undefined`
 * (Fields are absent, not empty groups: UI The absence of a picture of a hidden site).
 */
export function createWorkflowPhaseNames(
  graph: Pick<CreateWorkflowCausalityGraph, "phases"> | undefined,
): string[] | undefined {
  return namedPhases(graph)?.map((phase) => phase.name);
}

/**
 * and {@link createWorkflowPhaseNames} **matched by position**: the "simultaneously running" table: `out[i]` is the phase i
 * when a given stage is entered, the strands of the other phases are still running (the phases in the same given-stage table).
 *
 * The space is **the given stage**, not the phase table's causal graph: unknown phases (synthetic `unphased`) are skipped,
 * references to it, references to unlisted phases, or self-references are dropped — the side bar would get an out-of-bounds drop point and put "running at the same time"
 * at the wrong station. This is `DynamicWorkflowRunSubmitRequest.phaseAlongside` entered at `run-launched`,
 * and the side bar mini orbit paints the neighboring two stations in the band as double lines accordingly.
 *
 * No graph / no phase graph / no phase alongside → `undefined` (the whole field is absent, not an empty
 * set: its absence means "this orbit is a straight line").
 */
export function createWorkflowPhaseAlongside(
  graph: Pick<CreateWorkflowCausalityGraph, "phases"> | undefined,
): number[][] | undefined {
  const named = namedPhases(graph);
  if (named === undefined) return undefined;
  const indexOf = new Map(named.map((phase, index) => [phase.id, index]));
  let any = false;
  const out = named.map((phase, self) => {
    const indexes: number[] = [];
    for (const id of phase.alongside ?? []) {
      const index = indexOf.get(id);
      if (index === undefined || index === self || indexes.includes(index)) continue;
      indexes.push(index);
    }
    any = any || indexes.length > 0;
    return indexes;
  });
  return any ? out : undefined;
}

/** The famous stage (declamation order, up to the top),`name` has been shortened. */
type CreateWorkflowNamedPhase = CreateWorkflowPhase & { name: string };

/**
 * The table that shared the two functions above: Causal picture**Famous**The phase, the order, the end of the
 * `CREATE_WORKFLOW_GRAPH_MAX_PHASES`. It is a function that makes them go to the same filter and fall into the same
 * in the space — `phaseAlongside[i]` that must be said `phaseNames[i]`
 * this station.
 */
function namedPhases(
  graph: Pick<CreateWorkflowCausalityGraph, "phases"> | undefined,
): CreateWorkflowNamedPhase[] | undefined {
  if (graph?.phases === undefined) return undefined;
  const named: CreateWorkflowNamedPhase[] = [];
  for (const phase of graph.phases) {
    const name = phase.name;
    if (name === undefined) continue;
    named.push({ ...phase, name });
    if (named.length >= CREATE_WORKFLOW_GRAPH_MAX_PHASES) break;
  }
  return named.length === 0 ? undefined : named;
}

// The two new fields are present only on runs "confirmed after actually launching one"; diagnosis-only results retain the original form.
// The manifest schema Not by raw The Belt:.strict() The meaning is that the form change must be a clear submission.
export const CreateWorkflowOutputSchema = z
  .object({
    diagnostics: z.array(CreateWorkflowDiagnosticSchema),
    ok: z.boolean(),
    response: z.string(),
    causalityGraph: CreateWorkflowCausalityGraphSchema.optional(),
    /** Only at the back run The time appears; not the general state field, therefore only this word size is received. */
    status: z.literal("backgrounded").optional(),
    /** The background task id ≡ taskId ≡ runId (The cancellation and status query are all key to it). */
    backgroundTaskId: z.string().min(1).optional(),
  })
  .strict();

export type CreateWorkflowOutput = z.infer<typeof CreateWorkflowOutputSchema>;

export const CreateWorkflowOutputJsonSchema = lazyToolJsonSchema(CreateWorkflowOutputSchema);
