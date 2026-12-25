// Local Host implementation of skill suggestions (specs/skill-suggestions.md). One owner: this
// service holds every running review and pending suggestion; the UI projects its state.
import { Emitter, type Event } from "@orvlet/rpc";
import {
  decideSkillReview,
  isRemoteWorkspaceIdentity,
  parseSkillSuggestionOutput,
  resolveSkillSuggestionPreferences,
  SKILL_SUGGESTION_QUERY_SOURCE,
  type AppSettings,
  type ModelSelection,
  type OrvletMessageWithParts,
  type RequestedSkillReviewOutcome,
  type RequestedSkillReviewResult,
  type SkillReviewMode,
  type SkillSuggestion,
  type SkillSuggestionState,
  type SkillSummary,
} from "@orvlet/shared";
import type { IOrvletAgentService } from "#src/orvlet-agent/orvletAgent.js";
import type { OrvletTaskIndexTerminalEvent } from "#src/orvlet-agent/orvletTaskIndexSyncer.js";
import type { ISkillsService } from "#src/skills/skills.js";
import { buildLearnedRulesSuggestion, buildSkillFileSuggestion, writeSuggestionFile } from "./suggestionBuilders.js";
import { buildLearnReviewPrompt, buildSkillReviewPrompt, buildTaskDigest, countToolCalls } from "./skillReviewPrompt.js";
import type { ISkillSuggestionService } from "./skillSuggestions.js";

const REVIEW_TIMEOUT_MS = 120_000;
const MAX_OUTPUT_TOKENS = 4_000;
const MAX_SUGGESTIONS = 20;
const CHILD_SESSION_KINDS = new Set(["workflow_child", "subagent_child", "nested_workflow_child", "selection_side_chat"]);

type Target = OrvletTaskIndexTerminalEvent["target"];
/** A terminal event, or a review the user asked for (Turn into skill, specs/task-quick-actions.md §1). */
type ReviewEvent = OrvletTaskIndexTerminalEvent & { requested?: boolean; mode?: SkillReviewMode };

export interface CreateSkillSuggestionServiceOptions {
  terminalEvents: Event<OrvletTaskIndexTerminalEvent>;
  agent: Pick<IOrvletAgentService, "readSession" | "generateWorkspaceText">;
  skills: Pick<ISkillsService, "list">;
  settings: { get(): Promise<Pick<AppSettings, "skillSuggestions">> };
  /** Title role model, else compaction role model; undefined falls back to the task's model. */
  resolveRoleModel: () => Promise<ModelSelection | undefined>;
  home: string;
  logger?: { info(message: string, details?: Record<string, unknown>): void; warn(message: string, details?: Record<string, unknown>): void };
  now?: () => number;
  /** Review deadline; tests shorten it. */
  reviewTimeoutMs?: number;
}

export type SkillSuggestionServiceImpl = ISkillSuggestionService & {
  /** Resolves when no review is running or queued (tests). */
  whenIdle(): Promise<void>;
  disposeAll(): void;
};

interface RunningReview {
  taskId: string;
  workspaceKey: string;
  startedAt: number;
  abort: AbortController;
  done: Promise<void>;
}


function workspaceKeyOf(target: Target): string {
  return target.workspaceIdentity?.trim() || target.workspacePath;
}

export function createSkillSuggestionService(options: CreateSkillSuggestionServiceOptions): SkillSuggestionServiceImpl {
  const now = options.now ?? Date.now;
  const reviewTimeoutMs = options.reviewTimeoutMs ?? REVIEW_TIMEOUT_MS;
  const log = options.logger;
  const suggestions = new Map<string, SkillSuggestion>();
  const reviewedToolCalls = new Map<string, number>();
  const emitter = new Emitter<SkillSuggestionState>();
  let running: RunningReview | null = null;
  let queued: ReviewEvent | null = null;
  let lastRequestedReview: RequestedSkillReviewResult | undefined;
  let idleWaiters: Array<() => void> = [];
  let evaluating = 0;
  let disposed = false;

  function state(): SkillSuggestionState {
    return {
      suggestions: [...suggestions.values()].map((suggestion) => structuredClone(suggestion)),
      reviews: running ? [{ taskId: running.taskId, workspaceKey: running.workspaceKey, startedAt: running.startedAt }] : [],
      ...(lastRequestedReview ? { lastRequestedReview: { ...lastRequestedReview } } : {}),
    };
  }
  const fire = () => emitter.fire(state());

  function settleIdle() {
    if (running || queued || evaluating > 0) return;
    const waiters = idleWaiters;
    idleWaiters = [];
    for (const resolve of waiters) resolve();
  }

  async function preferences() {
    return resolveSkillSuggestionPreferences((await options.settings.get()).skillSuggestions);
  }

  function isRemote(target: Target): boolean {
    const identity = target.workspaceIdentity?.trim();
    return Boolean(target.remoteSessionId || (identity && (identity.startsWith("remote:") || isRemoteWorkspaceIdentity(identity))));
  }

  function recordRequestedOutcome(event: ReviewEvent, outcome: RequestedSkillReviewOutcome): void {
    if (!event.requested) return;
    lastRequestedReview = {
      taskId: event.target.sessionId,
      workspaceKey: workspaceKeyOf(event.target),
      outcome,
      at: now(),
    };
  }

  async function decisionBase(event: ReviewEvent, options: { ignoreRunning?: boolean } = {}) {
    const target = event.target;
    const prefs = await preferences();
    return {
      enabled: prefs.enabled,
      minToolCalls: prefs.minToolCalls,
      failed: event.kind === "turn.failed",
      remote: isRemote(target),
      temporary: false, // temporary chats never enter the task index that emits these events
      hasPendingSuggestion: [...suggestions.values()].some((s) => s.taskId === target.sessionId),
      reviewRunning: !options.ignoreRunning && running?.taskId === target.sessionId,
      ...(event.phase ? { phase: event.phase } : {}),
      ...(event.requested ? { requested: true } : {}),
    };
  }

  /** The checks that need no session read (setting, failed turn, remote, waiting suggestion). */
  async function passesCheapChecks(event: ReviewEvent, options: { ignoreRunning?: boolean } = {}): Promise<boolean> {
    const base = await decisionBase(event, options);
    return decideSkillReview({ ...base, childSession: false, toolCallsSinceLastReview: Number.MAX_SAFE_INTEGER }).review;
  }

  async function evaluate(event: ReviewEvent): Promise<{ messages: OrvletMessageWithParts[]; model?: ModelSelection } | null> {
    const target = event.target;
    const base = await decisionBase(event);
    // Cheap checks first: no session read for a disabled, failed or remote turn.
    const early = decideSkillReview({ ...base, childSession: false, toolCallsSinceLastReview: Number.MAX_SAFE_INTEGER });
    if (!early.review) return null;
    // The existing runtime's snapshot carries the conversation; the task index's own reads use it too.
    // A requested review may start the project's runtime: the user asked for it.
    const snapshot = await options.agent.readSession({
      ...target,
      runtimePolicy: event.requested ? "start-if-needed" : "existing-only",
    });
    const messages = snapshot.messages;
    const total = countToolCalls(messages);
    const decision = decideSkillReview({
      ...base,
      childSession: CHILD_SESSION_KINDS.has(snapshot.session.sessionKind),
      toolCallsSinceLastReview: total - (reviewedToolCalls.get(target.sessionId) ?? 0),
    });
    if (!decision.review) {
      log?.info("Skill review skipped", {
        taskId: target.sessionId,
        reason: decision.reason,
        toolCalls: total,
        messages: messages.length,
      });
      return null;
    }
    reviewedToolCalls.set(target.sessionId, total);
    const model = snapshot.settings.model.current ?? snapshot.session.model;
    return { messages, ...(model ? { model } : {}) };
  }

  async function existingSkills(target: Target): Promise<SkillSummary[]> {
    const listed = await options.skills.list({
      workspacePath: target.workspacePath,
      ...(target.workspaceIdentity ? { workspaceIdentity: target.workspaceIdentity } : {}),
    });
    return listed.skills.filter((skill) => skill.scope === "workspace" || skill.scope === "user");
  }

  async function review(
    target: Target,
    input: { messages: OrvletMessageWithParts[]; model?: ModelSelection },
    signal: AbortSignal,
    requested = false,
    mode: SkillReviewMode = "skill",
  ) {
    const selection = (await options.resolveRoleModel().catch(() => undefined)) ?? input.model;
    if (!selection) {
      log?.info("Skill review skipped: no model", { taskId: target.sessionId });
      return "no-model" as const;
    }
    const skills = await existingSkills(target);
    const refs = skills.map((skill) => ({
      name: skill.name,
      description: skill.description,
      scope: skill.scope === "user" ? ("user" as const) : ("project" as const),
    }));
    const digest = buildTaskDigest(input.messages);
    const prompt = mode === "learn" ? buildLearnReviewPrompt(digest, refs) : buildSkillReviewPrompt(digest, refs);
    const result = await options.agent.generateWorkspaceText({
      workspacePath: target.workspacePath,
      ...(target.workspaceIdentity ? { workspaceIdentity: target.workspaceIdentity } : {}),
      selection,
      prompt,
      querySource: SKILL_SUGGESTION_QUERY_SOURCE,
      maxOutputTokens: MAX_OUTPUT_TOKENS,
      signal,
      requestTimeoutMs: reviewTimeoutMs,
    });
    if (signal.aborted) return;
    const parsed = parseSkillSuggestionOutput(result.text);
    if (!parsed.ok) {
      log?.info("Skill review output discarded", { taskId: target.sessionId, reason: parsed.reason });
      return;
    }
    const output = parsed.output;
    if (output.action === "none") return;
    if (output.action === "rules") {
      if (mode !== "learn") {
        log?.info("Skill review output discarded", { taskId: target.sessionId, reason: "rules-outside-learn" });
        return;
      }
      await suggestRules(target, output.rules, output.reason, signal);
      return;
    }
    const existing = skills.find((skill) => skill.name === output.name);
    if (output.action === "update" && !existing) {
      log?.info("Skill review output discarded", { taskId: target.sessionId, reason: "unknown-skill" });
      return;
    }
    const suggestion = await buildSkillFileSuggestion({
      target,
      workspaceKey: workspaceKeyOf(target),
      home: options.home,
      output,
      ...(existing ? { existing } : {}),
      now: now(),
    });
    // Turning the setting off stops automatic reviews; a review the user asked for still completes.
    if ((!requested && !(await preferences()).enabled) || signal.aborted) return;
    addSuggestion(suggestion);
  }

  /** A /learn rules suggestion for the project's AGENTS.md (specs/skill-suggestions.md, "/learn"). */
  async function suggestRules(target: Target, rules: string[], reason: string, signal: AbortSignal) {
    const suggestion = await buildLearnedRulesSuggestion({ target, workspaceKey: workspaceKeyOf(target), rules, reason, now: now() });
    if (!suggestion) {
      log?.info("Skill review output discarded", { taskId: target.sessionId, reason: "no-new-safe-rules" });
      return;
    }
    if (signal.aborted) return;
    addSuggestion(suggestion);
  }

  /** At most one suggestion per task (the newest) and MAX_SUGGESTIONS in total. */
  function addSuggestion(suggestion: SkillSuggestion) {
    for (const [id, existing] of suggestions) if (existing.taskId === suggestion.taskId) suggestions.delete(id);
    suggestions.set(suggestion.id, suggestion);
    while (suggestions.size > MAX_SUGGESTIONS) suggestions.delete(suggestions.keys().next().value!);
  }

  function start(event: ReviewEvent, input: { messages: OrvletMessageWithParts[]; model?: ModelSelection }) {
    const abort = new AbortController();
    // The deadline is a failure for the requester, not a cancellation (specs/task-quick-actions.md §1).
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      abort.abort();
    }, reviewTimeoutMs);
    timer.unref?.();
    const abortedOutcome = (): RequestedSkillReviewOutcome => (timedOut ? "failed" : "cancelled");
    const current: RunningReview = {
      taskId: event.target.sessionId,
      workspaceKey: workspaceKeyOf(event.target),
      startedAt: now(),
      abort,
      done: Promise.resolve(),
    };
    running = current;
    fire();
    current.done = review(event.target, input, abort.signal, event.requested === true, event.mode ?? "skill")
      .then((note) => {
        if (abort.signal.aborted) return recordRequestedOutcome(event, abortedOutcome());
        const suggested = [...suggestions.values()].some(
          (suggestion) => suggestion.taskId === event.target.sessionId && suggestion.createdAt >= current.startedAt,
        );
        recordRequestedOutcome(event, note ?? (suggested ? "suggested" : "none"));
      })
      .catch((error: unknown) => {
        recordRequestedOutcome(event, abort.signal.aborted ? abortedOutcome() : "failed");
        if (timedOut) log?.warn("Skill review timed out", { taskId: event.target.sessionId });
        if (!abort.signal.aborted) {
          log?.warn("Skill review failed", {
            taskId: event.target.sessionId,
            errorName: error instanceof Error ? error.name : typeof error,
          });
        }
      })
      .finally(() => {
        clearTimeout(timer);
        if (running === current) running = null;
        fire();
        const next = queued;
        queued = null;
        if (next && !disposed) void handle(next);
        settleIdle();
      });
  }

  async function handle(event: ReviewEvent): Promise<void> {
    if (disposed) return;
    // A newer turn of the task under review supersedes the running review.
    if (running?.taskId === event.target.sessionId) running.abort.abort();
    if (running) {
      // Only a newer ELIGIBLE task replaces the queued one (specs/skill-suggestions.md, rule 5): an
      // ineligible event (failed turn, setting off, remote, waiting suggestion) never drops it. The
      // task under review was just superseded, so its own running review does not count here.
      evaluating += 1;
      let eligible = false;
      try {
        eligible = await passesCheapChecks(event, { ignoreRunning: running?.taskId === event.target.sessionId });
      } catch (error) {
        log?.warn("Skill review check failed", {
          taskId: event.target.sessionId,
          errorName: error instanceof Error ? error.name : typeof error,
        });
      } finally {
        evaluating -= 1;
      }
      if (!eligible) {
        recordRequestedOutcome(event, "none");
        if (event.requested) fire();
        settleIdle();
        return;
      }
      if (running && !disposed) {
        queued = event;
        return;
      }
      // The running review ended meanwhile: evaluate this event now.
    }
    if (disposed) return;
    evaluating += 1;
    try {
      const input = await evaluate(event);
      if (input && !running && !disposed) start(event, input);
      else if (input && running) queued = event;
      else if (!input) {
        recordRequestedOutcome(event, "none");
        if (event.requested) fire();
      }
    } catch (error) {
      if (event.requested) {
        recordRequestedOutcome(event, "failed");
        fire();
      }
      log?.warn("Skill review check failed", {
        taskId: event.target.sessionId,
        errorName: error instanceof Error ? error.name : typeof error,
        // Validation paths only (no values): enough to find a schema mismatch.
        ...(error && typeof error === "object" && "issues" in error && Array.isArray(error.issues)
          ? { issuePaths: error.issues.slice(0, 5).map((issue: { path?: unknown[] }) => (issue.path ?? []).join(".")) }
          : {}),
      });
    } finally {
      evaluating -= 1;
      settleIdle();
    }
  }

  const subscription = options.terminalEvents((event) => {
    void handle(event);
  });

  return {
    async getState() {
      return state();
    },

    async saveSuggestion(request) {
      const suggestion = suggestions.get(request.suggestionId);
      if (!suggestion) throw new Error("This suggestion is no longer available.");
      const useAlternate = suggestion.action === "create" && request.scope && request.scope !== suggestion.target.scope;
      const path = useAlternate ? suggestion.target.alternatePath! : suggestion.target.path;
      await writeSuggestionFile(suggestion, path);
      suggestions.delete(suggestion.id);
      fire();
      return { path };
    },

    async requestReview(params) {
      const target: Target = {
        workspacePath: params.workspacePath,
        ...(params.workspaceIdentity ? { workspaceIdentity: params.workspaceIdentity } : {}),
        sessionId: params.taskId,
      };
      if (isRemote(target)) return { accepted: false, reason: "remote" };
      if ([...suggestions.values()].some((suggestion) => suggestion.taskId === params.taskId)) {
        return { accepted: false, reason: "pending-suggestion" };
      }
      if (running?.taskId === params.taskId) return { accepted: false, reason: "review-running" };
      // Same admission as a terminal event: one review at a time, newer requests replace the queued one.
      void handle({ target, kind: "turn.completed", requested: true, ...(params.mode === "learn" ? { mode: "learn" as const } : {}) });
      return { accepted: true };
    },

    async dismissSuggestion(params) {
      if (suggestions.delete(params.suggestionId)) fire();
    },

    async cancelReview(params) {
      if (!params.taskId) queued = null;
      if (running && (!params.taskId || running.taskId === params.taskId)) running.abort.abort();
      settleIdle();
    },

    onDidChangeState: emitter.event,

    whenIdle() {
      if (!running && !queued && evaluating === 0) return Promise.resolve();
      return new Promise<void>((resolve) => idleWaiters.push(resolve));
    },

    disposeAll() {
      disposed = true;
      queued = null;
      running?.abort.abort();
      subscription.dispose();
    },
  };
}
