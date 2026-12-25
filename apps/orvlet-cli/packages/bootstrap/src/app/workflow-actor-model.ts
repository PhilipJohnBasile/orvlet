// ============================================================
// workflow actor model (run choice / journal pin → AgentRuntime model configuration)
// ============================================================
//
// persona model (`model?: "main" | "lite"`). The host here is the source of the lite model after provider rebuild,
// "lite" and "main" are the same in this respect — both inherit the parent session's current model.
//
// This module answers only one question: **what model should this actor's session run on?** Three sources are ranked by priority:
// this run's `subagentModel` (`subagent_model` of `CreateWorkflow` / `AmendWorkflow`) > resume pin (journal's last real run model) > the parent session's current model.
// A sister module of workflow-actor-tools.ts on the same pattern: one covers the tool side, one covers the model side,
// All of this happens on the driver side runtime when the factory builds the AgentRuntime.

import type { ModelSelection } from "@orvlet/shared/model-selection";
import { parseProviderQualifiedModelSelection } from "./provider-registry-selection.js";

/** Analyze the model facts required by the host side. */
interface WorkflowActorModelHost {
  /**
   * The parent session's **current** model choice (`runtime.getSessionModelSelection()`). Only useful
   * when there is no run-level choice: compared against the pin to determine whether the pinned model is the parent's current main
   * model, and hence whether the pin should actually apply to this branch. Absent when the parent session has no choice yet.
   */
  parentSelection?: ModelSelection | undefined;
  /**
   * This run's own model (`CreateWorkflow` / `AmendWorkflow`'s `subagent_model`, read back from
   * the journal's `run-launched` event). **The whole choice**, including the reasoning
   * level: when the user says "run the sub-agents on qwen3-coder:30b$high", the level is part of the choice, so it cannot fall back here.
   *
   * Precedence: **the highest**. This is the user's run manifest; when a pin is present the model is simply
   * replaced or missing (see the function note below). The main agent is not affected — it only describes the sub-agent.
   */
  runSelection?: ModelSelection | undefined;
  /**
   * The workflow-actor role default (Settings → Default models), already checked as runnable.
   * It replaces the parent session's model as the baseline; a run choice and a resume pin still win.
   */
  roleSelection?: ModelSelection | undefined;
  /**
   * This actor's own persona pin (`agent(name, { model })`, row 1526), parsed from the frozen
   * persona. It is the script author's per-actor manifest: below the run choice (the user's
   * run-level decision), above the resume pin and the role default.
   */
  actorSelection?: ModelSelection | undefined;
}

/** The model slice of `AgentRuntimeConfig`. */
interface WorkflowActorModelPolicy {
  /**
   * Coverage in `AgentRuntimeConfig`. **An empty object means "not covered"**: the child
   * runtime's basis is the parent session's model selection (script-workflow-child-runtime.ts), so when there is no run
   * and no choice pin it is not written, and the parent's model is used.
   */
  configOverrides: {
    modelSelection?: ModelSelection;
  };
}

/**
 * When a pinned model cannot be constructed, the caller needs to know from the journal which model it was,
 * rather than guessing from a generic invalid-model-reference message.
 */
export class WorkflowActorPinnedModelError extends Error {
  readonly pinnedModel: string;

  constructor(pinnedModel: string, cause?: unknown) {
    super(`Cannot construct the model pinned for this subagent: ${pinnedModel}`);
    this.name = "WorkflowActorPinnedModelError";
    this.pinnedModel = pinnedModel;
    if (cause !== undefined) (this as { cause?: unknown }).cause = cause;
  }
}

/**
 * the run Choice and journal in pin Shoted to AgentRuntime The model configuration. pure function.
 *
 * `pinnedModel` This is this actor in journal in recorded `resolvedModel`(`providerId/modelId`),
 * only resume (Included amend-resume The seeds that were previously displaced) will bring it.
 *
 * The priority:**this run of `subagentModel` > resume pin > Parent Session Current Model**.
 *
 * | run The choice | pin | Analysis of results |
 * |---|---|---|
 * | There is | Voluntary (including deformity, not analyzed) | covered by run Choice (full and included) reasoning The archive) |
 * | none | none | Do not overwrite (father session current model) |
 * | none | = Parent Session Current Model | Not covered (which is now the main model) |
 * | none | ≠ Parent Session Current Model | covered by pin Choice analyzed |
 * | none | The Deficiency (Defense) provider The section) | {@link WorkflowActorPinnedModelError} |
 *
 * **Removal is the inheritance, the manifest value is the replacement.** resume / amend of `resolveInput` Yes `subagentModel` and
 * `max_concurrency` This is the rule; pin The same rule is used**The hidden district**One: No one `subagentModel`
 * Subagent model inheritance reuses the model actually run previously.
 * `subagentModel`, there is no lack of inheritance pin there is nothing
 * to say, so pin on line run under the choice — it keeps it
 * The silence moves, and `AmendWorkflow` with `subagent_model` This is the obvious, user-visible decision (confirming the window and
 * Output notes subagent model execution.
 * with live The work continuation agents run on the model of the front drive, and `run-launched` The confirmation window is another.
 * Models change this history will not be lost: new run own `dwf_actor` The line is new, the front line is still the old model lineage
 * It is said that “which time run We changed it.”
 *
 * Why should there be pin — it is **persona freeze the constant
 * persistence half**: persona in `agent()` when it is frozen,
 * while resume will be from journal rebuilt actor. no pin, The father’s session will change the main model between two operations, and will be in one
 * actor transcript The midway**Change a frozen identity**: The first half ask by model X produced , resume after that
 * by model Y Produced, without any place recording the identity changed.
 *
 * **v1 of pin-miss No Strategy run the selected path): fail rather than silently switch models.** pin Again to the host
 * When a model cannot be constructed (provider no, the model down line),
 * this function **not to return** to parent session model — that is
 * exactly pin
 * The silent identity change. deformed pin Here is the {@link WorkflowActorPinnedModelError} The failure;
 * Validates model availability against registry.
 * The purity function does not deliberately introduce the machine), it
 * will **the first ask** the model is called on node class errors arise
 * — this is intentional
 * Accepted: Later a bit loud failure, it is better than quietly changing a model to continue running resume When changing the model, there is only one way:
 * `AmendWorkflow` brought up `subagent_model`, That is exactly run Choose this one.
 *
 * This function**not produced**"In which model it will eventually run, the fact is that it will fall journal, Authority is created child
 * runtime and myself (`runtime.getSessionModelSelection()`). let runtime There is no “strategic thought”
 * Selected A, runtime Actually running B"These two things will be different from each other
 * dynamic-workflow-run-launch.ts of `journalActorResolvedModel`.
 */
export function workflowActorModelPolicy(
  host: WorkflowActorModelHost,
  pinnedModel?: string,
): WorkflowActorModelPolicy {
  // Run choose the full coverage, pin not even analyzed — it’s just Ben
  // run the shortage to be replaced.
  if (host.runSelection !== undefined) {
    return { configOverrides: { modelSelection: host.runSelection } };
  }
  // The persona pin (row 1526): this actor's own manifest. The resume pin of the same actor
  // records the same choice from its previous life, so the persona — the live source — wins.
  if (host.actorSelection !== undefined) {
    return { configOverrides: { modelSelection: withParentReasoningLevel(host.actorSelection, host.parentSelection) } };
  }
  const roleOverride =
    host.roleSelection === undefined ? {} : { modelSelection: host.roleSelection };
  if (pinnedModel === undefined) return { configOverrides: roleOverride };
  const pinned = parsePinnedModel(pinnedModel);
  // With a role default the baseline is the role model: a pin equal to it needs no separate override.
  if (host.roleSelection !== undefined && sameModelIdentity(pinned, host.roleSelection)) {
    return { configOverrides: roleOverride };
  }
  // The nail is the father’s session now model: delivery child runtime The basic line itself expresses “not covered” is**stronger**of
  // expressed — the base link reasoning options are inherited together,
  // and according to identity cover will change the option to one less
  // options the equal price.
  if (host.parentSelection !== undefined && sameModelIdentity(pinned, host.parentSelection)) {
    return { configOverrides: {} };
  }
  // The father session changed the main model between two runs. Still
  // nailed pin — the silent change of the model pin to change; to change;
  // go to AmendWorkflow of subagent_model (The one above).
  // reasoning Options are not counted on this path: pin The guard is**Model Identity**(providerId/modelId), journal I only remember these two parts.
  return { configOverrides: { modelSelection: withParentReasoningLevel(pinned, host.parentSelection) } };
}

// A pin carries identity only (`providerId/modelId`); inherit the parent session's reasoning
// level as an option so the registry can construct a model that requires one.
function withParentReasoningLevel(selection: ModelSelection, parentSelection: ModelSelection | undefined): ModelSelection {
  const reasoningLevel = parentSelection?.options?.reasoningLevel;
  return selection.options?.reasoningLevel !== undefined || reasoningLevel === undefined
    ? selection
    : { ...selection, options: { ...selection.options, reasoningLevel } };
}

/** pin In comparison with only two identities: journal Only remember `providerId/modelId`, options Not part of identity. */
function sameModelIdentity(a: ModelSelection, b: ModelSelection): boolean {
  return a.providerId === b.providerId && a.modelId === b.modelId;
}

/**
 * Analysis journal in pin.**No presumption provider**: pin It was written by the machine `providerId/modelId`,
 * Lack of provider The paragraph indicates that the record is not written (or changed) in this format, and that the father’s meeting provider to Repeat
 * It’s like guessing a new identity — it is pin it is better to fail,
 * rather to fail.
 */
function parsePinnedModel(pinnedModel: string): ModelSelection {
  const parsed = parseProviderQualifiedModelSelection(pinnedModel);
  if (parsed === undefined) throw new WorkflowActorPinnedModelError(pinnedModel);
  return parsed;
}

/**
 * A persona's `model` pin as a selection (row 1526). Same fail-loud rule as the journal pin:
 * a value that is not provider-qualified is an error, never a guess at the parent's provider.
 */
export function parsePersonaModelPin(model: string): ModelSelection {
  return parsePinnedModel(model);
}
