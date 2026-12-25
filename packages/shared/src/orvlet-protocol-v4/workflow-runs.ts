// ============================================================
// workflowRuns: schema for real-time operations of the dwf engine run (the workflowRuns key in snapshot.ts)
// ============================================================
// split out of snapshot.ts (run / actor / node / usage / limits),
// Removing it brings snapshot.ts back under the max-lines limit (same precedent as workspace-hook-review.ts).

import { z } from "zod";

import { workflowRunArtifactSummarySchema } from "./workflow-artifacts.js";

// ── workflowRuns: real-time operations of the dwf engine run ──
// Same mode as subagents: the operation mode belongs to the conversation project's authority, not the renderer's query cache.
// Engine RunEvent → a session event → here the key level is replaced generically, so there are no two clocks of "event" + other check RPC.
export const WORKFLOW_RUNS_LIMITS = {
  /** The most recent few runs; the oldest are evicted beyond that. */
  maxRuns: 8,
  /**
   * actors and nodes **combined**. Each node belongs to some actor, so the node world hides the
   * number of actors; the actors cap is lower (cap 32). It only becomes a normal 50-way fan-out in the inspector
   * for as few as 18 separate sub-agents, and the node table, engine and image, all three layers, are guarded. The only task of this field is to block
   * "the crazy script looping on `agent()`" — the state key would be blown up by the entire event stream, without bounds, O(N²) —
   * it is not a sub-agent limit in the product sense.
   */
  maxActors: 256,
  maxNodes: 256,
  /**
   * Detailed page Results in the area**Showing**The budget is much smaller than the engine run grade report The limit ( 256 of Article :
   * The limit on the protocol line is to show the budget, the limit of the engine is the contract, the two do not need to be equal
   * journal by (`dwf_node.kind = "report"`), Just don’t get into this high frequency state key.
   */
  maxReports: 64,
  maxReportPreviewLength: 2_048,
  maxResultPreviewLength: 2_048,
  maxErrorLength: 2_048,
  /**
   * At the same time, the upgrade problem bars are stopped. the real upper line of the engine side is
   * per-ask 3 The line × in flight ask Number of ( maxConcurrency), 32 In any reality caps It is sufficient;
   * It is also a defense line — a crazy script should not be able to blow
   * up a high frequency state key.
   */
  maxPendingQuestions: 32,
  /** The upper limit for displaying the question and its supplementary description. Same value as the event payload string (2048), so the normal path is never truncated. */
  maxQuestionLength: 2_048,
  /** The upper limit for the bare provider key (`${providerId}/${modelId}`). */
  maxConcurrencyKeyLength: 256,
  /**
   * The sub-agent model series (`providerId/modelId`, can be brought `$reasoningLevel` The line up. with the barrel
   * provider key Equivalent: The two are the same ethnic mark, but this may be more than one reasoning archive back mark.
   */
  maxSubagentModelLength: 256,
  /**
   * `run.concurrencyCeiling` The roof. the roof `min(16, cores − 2)` This world is just a bad burden
   * (reducer Read out of the boundary as not to be read, along with the known value).
   */
  maxConcurrencyCeiling: 1_024,
  /**
   * The sub-agent shows the name on the online top ( actor.name and pendingQuestion.actorName The name is the script author
   * Writing a list of characters (`agent("reader-" + paths.join("+"))`), reducer It must be cut down after this line:
   * Because of one 131 The name of the word renders every frame after the father’s session unrecorded and the subscription permanently invalid.
   */
  maxActorNameLength: 128,
  /**
   * User face product number. with the engine side
   * `ARTIFACT_CAPS.maxArtifactsPerRun` **the same value**, Reasons and maxReports Showing the budget <
   * The engine contract: the product’s engine limit is 32, Pressing the display field lower will only allow one to run on the upper limit
   * Screenshots silently drop a few cards on the side board, and these cards are the whole reason for this feature existing.
   */
  maxArtifacts: 32,
  /**
   * the number of stages entered. and display
   * The load `CREATE_WORKFLOW_GRAPH_MAX_PHASES` Equivalent: The phase that cannot be painted on the time line, not to be remembered in the projection.
   */
  maxPhases: 32,
  /** The name of the line above, with display of `CREATE_WORKFLOW_GRAPH_MAX_NAME_CHARS` The same value ( UI The name is linked to both sides). */
  maxPhaseNameLength: 128,
  /**
   * The **task summary** cap of one request (`instructionsHead` of `node-queued`). Equivalent to
   * `INSTRUCTIONS_HEAD_MAX_CHARS` on the engine side: the head has already been truncated at this line; this is the second gate on the line.
   * 240 is the length needed to "see what this subagent is being asked to do" — the full instructions text is transmitted on the protocol line,
   * the full instructions text journal: the sub-agent can access the full text in two places.
   */
  maxInstructionsHeadLength: 240,
  /** The latest tool calls the tool name above (and actor/node of siteId In the same quantity level, the tool name is the identifier not the text). */
  maxLastToolNameLength: 64,
  /**
   * Recently used tools**The goal**The upper line (file route, command head). with the engine side
   * `LAST_TOOL_TARGET_MAX_CHARS` This boundary is a security boundary at the same time: it only puts the next path or command head,
   * Not to put the parameter in the full text or document content — the
   * latter two should never appear on this high frequency state key.
   */
  maxLastToolTargetLength: 120,
} as const;

/**
 * The control of the flow has entered (`phase("…")` and mark).`name` It is the author’s original word (time line according to it) display of `phases[].name`); `rounds` It is entering
 * Number of times — the single (reducer take max), therefore resume the
 * reboot of the front line does not double it.
 */
export const workflowRunPhaseSchema = z.object({
  name: z.string().min(1).max(WORKFLOW_RUNS_LIMITS.maxPhaseNameLength),
  rounds: z.number().int().positive(),
});
export type WorkflowRunPhase = z.infer<typeof workflowRunPhaseSchema>;

/**
 * run Level use: Observation, not control.`spentTokens` Take directly
 * The engine `usage-updated` The total amount of the incident has been carried out (and `dwf_run.spent_tokens` The same synchronised step is written
 * The two are always equal `nodesUsed` it is Ben run has been sent
 * (dispatched) number of nodes, counted by nodes —
 * There is no limit to reverse, nor need.
 */
export const workflowRunUsageSchema = z.object({
  spentTokens: z.number().int().nonnegative(),
  nodesUsed: z.number().int().nonnegative(),
});
export type WorkflowRunUsage = z.infer<typeof workflowRunUsageSchema>;

/**
 * An actor's `status` is **derived from** three things:
 * the engine emits no actor lifecycle events other than `actor-created`, so the actor's state is derived from
 * its nodes and the run's termination:
 *   - `running`: some node is executing / repairing / nudged (a model request has been issued and is running);
 *   - `waiting`: a live node exists (queued / dispatched / waiting: not yet sent, waiting for a slot or escaping,
 *     **or** no node has run yet and the task is unfinished (not built yet));
 *   - `completed`: everything else (all nodes have settled, or the run has terminated).
 * There is no observable actor-level failed: once a task fails it still counts as "this work is done", as reflected in the nodes.
 *
 * `sessionId` is the actor session ID (phase 5 of the transcript is also not in the same way—not in the right way Boundary C up,
 * but the run service computes it from `(runId, actorRef)` with the same determination function.
 */
export const workflowRunActorSchema = z.object({
  siteId: z.string().min(1).max(64),
  ordinal: z.number().int().nonnegative(),
  name: z.string().min(1).max(WORKFLOW_RUNS_LIMITS.maxActorNameLength).optional(),
  sessionId: z.string().min(1).max(256).optional(),
  status: z.enum(["waiting", "running", "completed"]),
  /**
   * This example**The Birth**In which stage: it ordinal At the moment it is made, control the flow is where `phase("…")` The Sign Name. UI by**The name**and `phases[].name`
   * Connected — the name is the only word shared by the engine and the
   * analyst, so the world and the `maxPhaseNameLength` the same value.
   *
   * There are two ways to read the absence, consumers must recognize: born before any label (screenplay is not written) `phase()`, or written in the back,
   * Or the incident is not having this key old CLI.
   */
  phaseName: z.string().min(1).max(WORKFLOW_RUNS_LIMITS.maxPhaseNameLength).optional(),
});
export type WorkflowRunActor = z.infer<typeof workflowRunActorSchema>;

/**
 * once ask by R**Last time**Appointment of the tool (`node-progress` to be carried).`name` The name of the tool;`target` One of
 * Short to the target that can be labeled — the route of the document
 * tools, Bash the command head, not read when absent.
 *
 * **Only these two keys are intended**: The parameter’s full text and file content do not enter this high frequency state key (every analyzed round is one),
 * They are in journal with the sub-agent in the record.`target` The world therefore is both the display of the budget and the guardian of that limitation.
 */
export const workflowRunNodeLastToolSchema = z.object({
  name: z.string().min(1).max(WORKFLOW_RUNS_LIMITS.maxLastToolNameLength),
  target: z.string().min(1).max(WORKFLOW_RUNS_LIMITS.maxLastToolTargetLength).optional(),
});
export type WorkflowRunNodeLastTool = z.infer<typeof workflowRunNodeLastToolSchema>;

/**
 * The single point (task / world-read) example: `phase` is the engine's **actually emitted** node event:
 *   queued → dispatched → executing ⇄ waiting → (repairing | nudged) → settled.
 * `executing` / `waiting` come from driver observations:
 * `node-executing` = the task's model request was actually issued; `node-waiting` = it is waiting for a process-level slot or is in the escape.
 * `dispatched` is the brief "session ready, first request not yet accessed" interval; read together with queued / waiting it means "waiting".
 *
 * `kind` is absent: resume's shortcut to end of life is `node-settled` (engine.ts),
 * without `node-queued`, while kind is only carried when queued.
 */
export const workflowRunNodeSchema = z.object({
  siteId: z.string().min(1).max(64),
  ordinal: z.number().int().nonnegative(),
  kind: z.enum(["ask", "world-read"]).optional(),
  phase: z.enum(["queued", "dispatched", "executing", "waiting", "repairing", "nudged", "settled"]),
  outcome: z.enum(["ok", "failed", "cancelled"]).optional(),
  cached: z.boolean().optional(),
  /** The nodes belong to actor The site id (world-read none actor). */
  actorSiteId: z.string().min(1).max(64).optional(),
  actorOrdinal: z.number().int().nonnegative().optional(),
  /**
   * This example**The Birth**At what stage,
   * Language and {@link workflowRunActorSchema} The same name key is the same: ordinal It was made at that moment
   * `phase("…")` The sign name, UI by name and `phases[].name` Relationship; absence = Born before any mark or old CLI.
   *
   * ⚠ with above `phase` **not**One thing :`phase` The life cycle of the nodes ( queued / executing /
   * settled…), `phaseName` The scripture phase coordinates. the fields are specifically not called `phase` That is not to blend the two concepts together.
   *
   * The engine is only**The birth event**to get up (`node-queued`, and replay Directly sent in the fate
   * `node-settled { cached: true }`); The rest `node-*` Not with, by reducer Take it forward.
   */
  phaseName: z.string().min(1).max(WORKFLOW_RUNS_LIMITS.maxPhaseNameLength).optional(),
  /**
   * First ~240 characters of instructions from the prompt/ask, attached at node-queued
   * to describe what the subagent was tasked to do.
   */
  instructionsHead: z
    .string()
    .min(1)
    .max(WORKFLOW_RUNS_LIMITS.maxInstructionsHeadLength)
    .optional(),
  /**
   * This task's first round of analysis (1 to go, nudge round calculations), plus the accumulated number of tool calls and the last
   * tool call—delivered via `node-progress`, once per analysis round.
   *
   * The three together answer "Is it moving?": for a card in `executing` for ten minutes, only these numbers distinguish
   * "it's running long" from "it's dead". **With no `node-progress` in the old journal, all three are missing**,
   * and the reading page must display the absence as "unknown" rather than as "0" — 0 is the fact that "no tools have been called".
   *
   * The protocol is **last-write-wins**, not max (same example as `phases[].rounds`: on resume,
   * re-queued as a brand-new task, rounds restart from 1; taking max would keep the previous reading.)
   */
  turn: z.number().int().positive().optional(),
  toolCalls: z.number().int().nonnegative().optional(),
  lastTool: workflowRunNodeLastToolSchema.optional(),
  /**
   * Wall-clock milliseconds (event time of the projection) at which this ask was born (queued, or
   * settled from cache) and at which it settled. Absent for runs recorded before the projection
   * stamped events: the reading side shows "unknown", never zero (specs/background-tasks.md).
   */
  startedAt: z.number().int().nonnegative().optional(),
  endedAt: z.number().int().nonnegative().optional(),
  /**
   * Tokens this ask spent, summed from the engine's per-ask `usage-updated` observations. Absent
   * when the engine did not report any (old journals); last-write-wins across a resume re-queue.
   */
  tokens: z.number().int().nonnegative().optional(),
});
export type WorkflowRunNode = z.infer<typeof workflowRunNodeSchema>;

/**
 * this run and the two worlds,
 * The actual combination is**Both are small**:
 *
 * - `cap`: this run where provider key of**Shared**The current state of the door (the controller is key The bottle, the run and out,
 *   by `concurrency-changed` to move);`ceiling`: CPU The roof of the roof. the incident itself does not bring ceiling,
 *   Agreement according to that run The greatest I’ve ever seen `previous` / `next` The bar begins from the roof, so the first event
 *   `previous` It is it; it is only the highest value in a sequence that does not fall down.)
 * - `limit`: this run **own**The World (`CreateWorkflow` / `AmendWorkflow` of `max_concurrency`
 *   falling `caps.maxConcurrency`), by `run-started` Arrived, the whole run not moving.**Just below the roof
 *   presented**: Running on the roof run Like before, a key is not much.
 * - `cooldownMs`: with Retry-After The time of freezing is the time of freeze**The relative quantity**(same `retryInMs` the reason);
 *   `idle_reset` and run Finally cleanse it.
 *
 * UI only when `min(cap, limit) < ceiling` Showing the number of readings (see workflowRunConcurrencyView).
 */
export const workflowRunConcurrencySchema = z.object({
  key: z.string().min(1).max(WORKFLOW_RUNS_LIMITS.maxConcurrencyKeyLength).optional(),
  cap: z.number().int().positive(),
  ceiling: z.number().int().positive(),
  limit: z.number().int().positive().optional(),
  cooldownMs: z.number().int().nonnegative().optional(),
});
export type WorkflowRunConcurrency = z.infer<typeof workflowRunConcurrencySchema>;

/**
 * A script-delivered `report(item)` is **progressive output** (one section of the detailed page results).
 *
 * `report` differs from `log`: it has site identity and a journal entry, has its own `RunEvent`, so it enters
 * the event record and the results area, and also returns to the model as a completion notification; but it is **not in the cause map** (purely progressive output,
 * with no ordering meaning) and **does not enter `nodes[]`**—the workflow should not appear to be a node.
 *
 * `siteId × ordinal` is the identity (the journal key) and the protocol key: on script replay, every
 * `report` call runs again, and the same instance must be placed on the same line rather than two.
 *
 * is a **text preview**, not the raw value: serialization rules (strings as-is; the rest pretty JSON) and run output
 * go back to the source, counted once on the CLI side, so the renderer need not copy a serialization protocol;
 * this keeps the invariant "all payloads on the protocol boundary have a limit" in one string.
 */
export const workflowRunReportSchema = z.object({
  siteId: z.string().min(1).max(64),
  ordinal: z.number().int().nonnegative(),
  preview: z.string().max(WORKFLOW_RUNS_LIMITS.maxReportPreviewLength),
  /**
   * `report(item, artifactId)` The second point: to whom this article feeds?**Pre-signed signals**. The absence = No label, just as old Results The area.
   *
   * Articles with label**Still in `reports`**: One trail is a set of upper boundaries, the label is just more than one place to go, not a shift.
   * Top and Products id with ( 64), Because it is a product id.
   */
  artifactId: z.string().min(1).max(64).optional(),
});
export type WorkflowRunReport = z.infer<typeof workflowRunReportSchema>;

/**
 * A **pending** upgrade question: some actor is truly blocked
 * (bad doors, contradictory instructions, lack of key facts), escalates the question to the main agent, and stops its own task waiting for the answer.
 *
 * Identity is `qid` (unique, per run), not a site example—escalations have **no** site identity: they do not write dwf_node
 * nor consume maxNodes, but count as slow tool calls **within** a task turn. So the key is qid, while actor is only
 * a characteristic. and nodes/actors/reports are three different key tables (siteId, ordinal).
 *
 * `actorSiteId` / `actorOrdinal` may therefore be absent from `WorkflowRunNode`'s shape: a
 * record that does not ask who the questioner is still shows—this is because the question is caught **seeded**, to
 * a reader who cannot resolve the actor ref would hide the whole question and destroy its only underlying value. `actorName` is the persona
 * name, and is absent for anonymous actors (the event side does not intentionally synthesize an underlying label, and consumers decide on their own how to render "unknown").
 *
 * **pure memory, empty when the run ends**: the truth is that CLI deferred state lives in the process. When the process dies the deferred state does not,
 * "who still owes an answer" ceases to matter at the end of the run—by definition, at the final run no one is listening.
 */
export const workflowRunPendingQuestionSchema = z.object({
  /** The only problem in the whole id (form as `dwfq-<runId Part of>-<seq>`). The Lord responds according to it. */
  qid: z.string().min(1).max(128),
  actorSiteId: z.string().min(1).max(64).optional(),
  actorOrdinal: z.number().int().nonnegative().optional(),
  actorName: z.string().min(1).max(WORKFLOW_RUNS_LIMITS.maxActorNameLength).optional(),
  question: z.string().min(1).max(WORKFLOW_RUNS_LIMITS.maxQuestionLength),
  context: z.string().min(1).max(WORKFLOW_RUNS_LIMITS.maxQuestionLength).optional(),
  /**
   * Question time (epoch taken from the event—this module is pure and no clock is available).
   *
   * The event side **must fill** it (the driver is the only producer, taking `Date.now()` together with the stop record); here it is still optional:
   * old development-machine journals may have emitted askedAt, so the rendering side treats "present" as showing a long waiting time,
   * and the absence is not a mistake.
   */
  askedAt: z.number().int().nonnegative().optional(),
});
export type WorkflowRunPendingQuestion = z.infer<typeof workflowRunPendingQuestionSchema>;

export const workflowRunSchema = z.object({
  runId: z.string().min(1).max(128),
  /** Start this run of CreateWorkflow Tools Calling (tools card) → The link key on the detail page). */
  toolCallId: z.string().min(1).max(128).optional(),
  status: z.enum(["pending", "running", "completed", "errored", "stopped"]),
  /** `status === "stopped"` Just present. */
  stopReason: z.enum(["user", "model", "provider", "interrupted", "superseded"]).optional(),
  /**
   * lineage The two sides: Ben run Which is modified run
   * (`run-started` The load `resumedFrom`), and Ben run (which is replaced and replaced)`run-settled` The load
   * `supersededBy`, Only follow `stopReason: "superseded"` They appear both optional, Reasons and `reports` with:
   * Add the field to the already state key, old CLI When they do not give them less one key is degraded, not the whole is lost.
   */
  resumedFrom: z.string().min(1).max(128).optional(),
  supersededBy: z.string().min(1).max(128).optional(),
  usage: workflowRunUsageSchema,
  error: z.string().min(1).max(WORKFLOW_RUNS_LIMITS.maxErrorLength).optional(),
  /**
   * can be recovered.**Really present**.
   *
   * by CLI in `run-settled` loaded on resume The same word on the door is given ( live by toProgressPayload and count,
   * Cold back by adding journal and the accounting, reducer only
   * transportation — UI never put on themselves status + failureCode the
   * guidance
   * (The two words are always unconformed one day: the button is lighting but the command is rejected). optional The reason and `reports` The: There is already
   * Adding fields, old CLI When it is not released, less one key is degraded, not the whole of it is lost.
   */
  resumable: z.literal(true).optional(),
  resultPreview: z.string().max(WORKFLOW_RUNS_LIMITS.maxResultPreviewLength).optional(),
  actors: z.array(workflowRunActorSchema).max(WORKFLOW_RUNS_LIMITS.maxActors),
  nodes: z.array(workflowRunNodeSchema).max(WORKFLOW_RUNS_LIMITS.maxNodes),
  /**
   * Progressive items reported by report(item) in submission order.
   * Key is omitted when no reports exist so UI components don't render empty containers.
   */
  reports: z.array(workflowRunReportSchema).max(WORKFLOW_RUNS_LIMITS.maxReports).optional(),
  /**
   * Escalation questions pending, ordered by question order. **The whole key may be absent** (not a crowd, same practice as `reports`:
   * the sidebar does not render this whole area, rather than leaving an empty patch for a run with no questions.)
   *
   * "This key is **normal**, and it will come back: a question once answered disappears from the table, and the last answer is done
   * consumers cannot take "having seen this key once" to mean it will always exist."
   *
   * The second reason it is optional, like `reports`, is that fields were added to a **stateful key**, and known keys
   * errors will not be dismissed—it will be filled so that any old CLI that doesn't emit the field doesn't lose the whole record.
   */
  pendingQuestions: z
    .array(workflowRunPendingQuestionSchema)
    .max(WORKFLOW_RUNS_LIMITS.maxPendingQuestions)
    .optional(),
  /**
   * and find the list (see {@link workflowRunConcurrencySchema}). only when**There is one lower than the roof**when
   * Presented: received `concurrency-changed`(Shared bars are limited to low flow pressure), or `run-started` Bring a lower than the roof
   * of `limit`(Users this time run No limit for both of them run He was running on the roof, no thing to say.
   * optional The reason and `reports` / `pendingQuestions` with .
   */
  concurrency: workflowRunConcurrencySchema.optional(),
  /**
   * The ceiling (`run-started` payload `concurrencyCeiling`, placed in the payload by the CLI process).
   * Difference from `concurrency.ceiling`: that one reads the number of slots at its own water level and is only present with slots; this one is **read-only**,
   * no matter how far a run is below it—the "blast layer" configuration stops here. It is optional for the same reason as `concurrency`: old CLIs don't have it, and a missing key is a degradation.
   */
  concurrencyCeiling: z
    .number()
    .int()
    .positive()
    .max(WORKFLOW_RUNS_LIMITS.maxConcurrencyCeiling)
    .optional(),
  /**
   * This time run of**The Child Agent**What kind of model (`CreateWorkflow` / `AmendWorkflow` of `subagent_model`
   * falling to the load `subagentModel`), The standard series `providerId/modelId`, can be brought `$reasoningLevel` The latter.
   * by `run-started` arrived, the whole run don’t move — and
   * `concurrency.limit` the user this time run established
   * Conditions not rise during operation.
   *
   * **This time the user run Present when the model is specified**: Not specified run The agent follows the session model. There’s nothing to say.
   * The lead agent stays on the session model anyway, so the key is just the sub-agent side.
   * optional The reason and `reports` / `concurrency` The same letter: Add fields to the already state key, old CLI When it does not
   * Less one key is degradation, not the whole is lost.
   */
  subagentModel: z.string().min(1).max(WORKFLOW_RUNS_LIMITS.maxSubagentModelLength).optional(),
  /**
   * User-facing artifacts published by the workflow run. Key is omitted when none exist.
   * Each entry contains the latest version of that artifact ID.
   */
  artifacts: z
    .array(workflowRunArtifactSummarySchema)
    .max(WORKFLOW_RUNS_LIMITS.maxArtifacts)
    .optional(),
  /**
   * In the first phase, it is ordered.
   * **The whole key may be absent**; optional for the same reason as `reports` (old CLIs don't emit it, and a missing key is degradation,
   * not an error). The timeline assumes it lights up zero members, and all stations are "first" before the task starts.
   */
  phases: z.array(workflowRunPhaseSchema).max(WORKFLOW_RUNS_LIMITS.maxPhases).optional(),
  /** The control flow end entry stage name (the last section) `phase-entered`); He has never entered any stage of absence. */
  currentPhase: z.string().min(1).max(WORKFLOW_RUNS_LIMITS.maxPhaseNameLength).optional(),
  /**
   * The script**Declaration**The report, according to the statement (`run-launched.phaseNames`). and `phases`(Have entered) complementary: the side bar mini orbit according to this painting the site that has not yet arrived in front.
   * 0 of / previous CLI / The entire key is absent when no script is marked.
   */
  phaseNames: z
    .array(z.string().min(1).max(WORKFLOW_RUNS_LIMITS.maxPhaseNameLength))
    .max(WORKFLOW_RUNS_LIMITS.maxPhases)
    .optional(),
  /**
   * Index-matched alongside data for phaseNames: phaseAlongside[i] contains indices
   * of other phases that run concurrently with phaseNames[i].
   */
  phaseAlongside: z
    .array(z.array(z.number().int().nonnegative()).max(WORKFLOW_RUNS_LIMITS.maxPhases))
    .max(WORKFLOW_RUNS_LIMITS.maxPhases)
    .optional(),
  /**
   * actors / nodes / reports / pendingQuestions / artifacts / phases Touching the upper position;
   * The original facts remain journal.
   */
  truncated: z.boolean().optional(),
  /** The last one that has been agreed journal sequence; Increase the conditions for the recovery of the event log. */
  lastEventSequence: z.number().int().nonnegative(),
});
export type WorkflowRunState = z.infer<typeof workflowRunSchema>;

export const workflowRunsStateSchema = z.object({
  revision: z.number().int().nonnegative(),
  runs: z.array(workflowRunSchema).max(WORKFLOW_RUNS_LIMITS.maxRuns),
});
export type WorkflowRunsState = z.infer<typeof workflowRunsStateSchema>;
