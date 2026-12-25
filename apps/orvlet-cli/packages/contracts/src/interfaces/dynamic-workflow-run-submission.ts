import type { ModelSelection } from "../model/model.js";
import type { SessionId, ToolCallId } from "./shared.js";
import type { TraceContext } from "../tracing/tracer.js";
import type { TurnOrigin } from "@orvlet/shared/dec2026-audit-hardening";

/**
 * once workflow run The script text is authorized entry (compilation, site The table, schema of synthesis, lowering
 * All is derived from it), so here only send the script and execute the
 * following text, not send any compilation of the product — "compilation
 * once” is happening
 * The port is located ( run service), The calling party should not have the concept of compilation of products.
 */
export interface DynamicWorkflowRunSubmitRequest {
  /** The workflow source code, stored verbatim (`dwf_run.script_text`); resume relies on it. */
  scriptText: string;
  /** The run's working directory (sandbox process cwd, the world-readable roots). */
  cwd: string;
  /**
   * The run's display name (`CreateWorkflow`'s optional `input.name`). Falls back to `dwf_run.name`, which is used as a label.
   * Purely display metadata: not involved in execution or resume checks; when absent, it is unnamed (the page reads the first line of the script).
   */
  name?: string;
  /**
   * The actual arguments of this run (the saved workflow's declared parameters; the tool side has validated them against the declaration and filled in the defaults).
   *
   * Unlike `name`, this is **not** display metadata: it is persisted as `dwf_run.args_json` and injected into the sandbox to become the script-read
   * `args` global; it is part of the run’s identity — resume re-saves this
   * part and will never receive a new
   * value; when the field is absent, it is `{}`.
   */
  args?: Record<string, unknown>;
  /** Starts this run; engine events are projected back to the session. */
  parentSessionId?: SessionId | string;
  /** Starts this run's `CreateWorkflow` tool invocation (tools card → the link key on the detail page). */
  toolCallId?: ToolCallId | string;
  /**
   * The inputId of the round that started the run: the child agent's
   * `agent_step` returns this message; only the center fills it in when starting (`startSavedWorkflowRun` produces a
   * UUID v7, and controlOnly shares the starting wheel); on the chat path it is absent, and the run service derives it from the parent runtime's activity.
   */
  launchInputId?: string;
  /**
   * The phase table captured from the declaration (a diagram of known phases, declaration order, ≤ 32 × 128; `createWorkflowPhaseNames`). The engine writes it
   * at the `run-launched` point, and sessions-index projects it to draw the front sites of the sidebar mini-track. Purely display metadata: not involved in execution,
   * not involved in resume; absent `phase()` marks are simply not drawn.
   */
  phaseNames?: string[];
  /**
   * This run's own concurrency ceiling: the number in flight and the fallback
   * `dwf_run.caps_max_concurrency`; resume takes care of it too. **Absence means no ceiling** (the machine has a value,
   * `resolveWorkflowConcurrencyCeiling`); given one, it is clamped to
   * `[1, ceiling]` — it can only be lowered, never raised.
   * The tool layer's `resolveInput` already ran once (the confirmation window shows the actual effective value); here it is the port's own contract.
   */
  maxConcurrency?: number;
  /**
   * The model this run's subagents run on, journaled in the
   * `run-launched` event; resume relies on it. **When absent, the model is the launch session's model**.
   *
   * It is a structured {@link ModelSelection}, not a string: the tool layer **already** resolves the user's name against the model directory
   * once (not resolved before the confirmation window returns), and the
   * port must not resolve the name again — that is where the two
   * answers would come from. The main agent is unaffected: it stays on the session model.
   */
  subagentModel?: ModelSelection;
  /**
   * The script's **absolute path** for this run. Like {@link subagentModel}, it goes the same way: `run-launched` records it once, the engine never reads
   * it back from SQL (`dwf_run` has no such column), and both UIs read it from the event.
   *
   * ⚠ In the artifact contract, `sourcePath` is the artifact's location; here it is the **script's** location.
   *
   * It is absent when this run has no edited script file (for projects that cannot be written to the draft, runs started before the upgrade). On the model-facing side
   * it therefore falls back to the old wording "revise the script and submit it again"; it is purely model-facing data: desktop and TUI do not display it.
   */
  scriptPath?: string;
  /**
   * **Positionally matched** with {@link DynamicWorkflowRunSubmitRequest.phaseNames}, the "together running" table
   * (`createWorkflowPhaseAlongside`): `phaseAlongside[i]` is the phase still running in other stages when entering `phaseNames[i]`—
   * the **downstream** stage. It lets the sidebar mini-track on the same `phaseNames` page draw two parallel stations as
   * a double line.
   *
   * Positioned alongside `phaseNames`: purely display metadata, emitted at the same point as `run-launched`; the engine does not read it. When there is no parallel phase,
   * the entire field is absent (absence means "this track is a straight line").
   */
  phaseAlongside?: number[][];
  /**
   * The user ticked "Let workflow agents act without asking (Full access)" in this run's
   * confirmation. Only the core's CreateWorkflow tool sets it, from the permission answer; absent
   * means the actors follow the parent task's mode and never run in Full access
   * (specs/dynamic-workflows.md, "Permission mode"). Not journaled: a resumed run never has it.
   */
  actorsFullAccess?: true;
  /**
   * The origin of what started this run when a command, not a turn, started it (row #3453): the
   * actors take it. Absent: the origin of the turn named by `trace.turnId`; unknown fails closed.
   */
  turnOrigin?: TurnOrigin;
  trace: TraceContext;
}

/** {@link DynamicWorkflowRunPort.resume} options: who resumes the run decides its actors' origin (row #3453). */
export interface DynamicWorkflowRunResumeOptions {
  /** The origin of the command that resumes the run. */
  turnOrigin?: TurnOrigin;
  /** The trace of the turn that resumes it (the `ResumeWorkflowRun` tool); used when `turnOrigin` is absent. */
  trace?: TraceContext;
}

export interface DynamicWorkflowRunSubmitOptions {
  signal?: AbortSignal;
}

/**
 * Submit success: on success, only runId is returned. It is at the same time backgroundTaskId and cancelBackgroundWork's
 * workId (runId ≡ taskId ≡ workId); the three routes do not require their own identity; submitting a run is not refused:
 * connection failure (broken build, journal unavailable) is still thrown.
 */
export type DynamicWorkflowRunSubmitResult = { ok: true; runId: string };

/**
 * {@link DynamicWorkflowRunPort.amend} The request.
 *
 * The amendment is **supersede**: Created with a new script**New run**, Previously driving journal Introduction to “Every Name” actor It has finished ask
 * “First” and world node to cache. Front drive **can still fly** — this
 * is the reason why this method exists: service stop it first,
 * Once it is completed, re-imposed, re-started, once the call is completed the model is no longer needed TaskStop + The question + Submit three steps.
 * and `scriptText` Full Release: Modified run Representation of the script; Representation ( saved The source is not modified.
 */
export interface DynamicWorkflowRunAmendRequest {
  scriptText: string;
  cwd: string;
  /** The modified front drive run. the arbitrary state. */
  predecessorRunId: string;
  /** New run Exhibition name; when the absence service Following the advance name. */
  name?: string;
  parentSessionId?: SessionId | string;
  /** Start this amendment AmendWorkflow Recommendation of the tool (new run The tool card → Detailed page link key). */
  toolCallId?: ToolCallId | string;
  /** **The new script**The statement of the phase; meaning of the word {@link DynamicWorkflowRunSubmitRequest.phaseNames}. */
  phaseNames?: string[];
  /**
   * New run The word is the word; the word is the {@link DynamicWorkflowRunSubmitRequest.maxConcurrency}(The absence is the roof).
   * "to take advantage of the advance drive,`null` The discharge is “Yes”**The tool**the three states, within `AmendWorkflow` of `resolveInput`
   * A number or absence here — confirm that the window will display the
   * value that is used along, so that rule can only live in the handler
   * before.
   */
  maxConcurrency?: number;
  /**
   * New run The sub-agent model; the word with {@link DynamicWorkflowRunSubmitRequest.subagentModel}(The absence
   * Inherits to the session model`null` “Clean” is**The tool**the three states, within `AmendWorkflow` of
   * `resolveInput` The same re-analysis is a choice or absence here.
   */
  subagentModel?: ModelSelection;
  /**
   * **The new script**The absolute path of which document; the word with which {@link DynamicWorkflowRunSubmitRequest.scriptPath}.
   *
   * Different from the sub-model and sub-model**No three**: The modified record is always the script this time modified from which file
   * (`path` submitting is that document, the internal union submitting is
   * the draft that was just written), never following the front drive —
   * the road direction
   * It is**The old script**, Remember it new run The next time the model is to edit a file that is no longer running.
   */
  scriptPath?: string;
  /**
   * **The new script**The “in the same time running” table; meaning with {@link DynamicWorkflowRunSubmitRequest.phaseAlongside}
   * (The following is in this request `phaseNames` Not the table of the front).
   */
  phaseAlongside?: number[][];
  /**
   * New run For the first time, it was the first time that the (`dwf_run.args_json`). The absence means the modification does not have any implications (the contract of the tool path is unchanged).
   * only GUI The “configuration” transmits it: it runs back is the front drive of its script, the script is read exactly the real sign when the front drive starts; not to follow, one with real sign
   * The stored workflow that starts from the center will be empty `args` to run.
   */
  inheritArgs?: true;
  /** Same meaning as {@link DynamicWorkflowRunSubmitRequest.actorsFullAccess}, from AmendWorkflow's confirmation. */
  actorsFullAccess?: true;
  /** Same meaning as {@link DynamicWorkflowRunSubmitRequest.turnOrigin}. */
  turnOrigin?: TurnOrigin;
  trace: TraceContext;
}

/**
 * amend The reason for the rejection of the structural. both of the models are**Two different steps**(Change one run id / Remove the modification once
 * all new run), The document can be operated on the tool layer, the port only carries the differential key.
 *
 * No “First Driver Still Flying” this article: The flight of the front Driver is stopped and not rejected (Old Edition of the Flight) `not_amendable` Coming with it
 * "Stop the questioning stopped Re-entry “the competition disappears from this point”).
 *
 * **Rejection is zero side effects**: Pre-examination stops the front drive**beforehand**Running, not being rejected dwf_run No registered articles,
 * The front drive is running.
 */
export type DynamicWorkflowRunAmendRefusalReason =
  /** journal There is no frontman run. */
  | "run_not_found"
  /** The front drive has completed but lacks information border accounts ask, Imported transfer cuts are not to be discussed (collective refusal, no downward return). */
  | "missing_boundaries";

export type DynamicWorkflowRunAmendResult =
  | {
      ok: true;
      runId: string;
      /** The aircraft are on the front and are present when this amendment is stopped= predecessorRunId); The advance has already been settled and is absent. */
      supersededRunId?: string;
    }
  | { ok: false; reason: DynamicWorkflowRunAmendRefusalReason };

/**
 * Cancelled the start.`user` / `model` There are two stop entrances initiator; `{ superseded }` is amend path
 * Stopped at the flight drive: New run of id In the case of a discount in the front box (`supersededBy`).
 */
export type DynamicWorkflowRunCancelInitiator = "user" | "model" | { superseded: string };
