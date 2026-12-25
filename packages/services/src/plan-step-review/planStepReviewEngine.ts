// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Independent review of each finished plan step with a bounded fix loop (specs/plan-step-review.md).
// The plan-step commit engine reports a finished step with its window; this engine reviews that scope
// with a hidden read-only reviewer on the default review model, publishes the outcome and findings
// for the Review pane, posts a fix request to the worker's chat on `request_changes` (at most
// `fixRounds` times per step) and reviews the same scope again when the fix turn ends. A review whose
// answer does not validate is "Review failed", never an approval.
import { lstat, readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  CHANGE_REVIEW_MAX_FILE_PATCH_CHARS,
  CHANGE_REVIEW_MAX_TOTAL_PATCH_CHARS,
  type ChangeReviewFile,
  type ChangeReviewResult,
} from "@orvlet/shared/change-review";
import {
  PLAN_STEP_REVIEW_MAX_FILES,
  buildPlanStepFixRequest,
  validatePlanStepReviewVerdict,
  type PlanStepReviewRecord,
  type PlanStepReviewStatus,
  type PlanStepReviewVerdict,
} from "@orvlet/shared/plan-step-review";
import { createGitCommandProvider, type GitCommandProvider } from "../git/providers/gitCommandProvider.js";
import type { FinishedPlanStep, PlanStepTarget } from "../git/planStepTypes.js";

type Scope = NonNullable<FinishedPlanStep["scope"]>;

export interface PlanStepReviewEngineOptions {
  settings(workspace: { workspacePath: string; workspaceIdentity?: string }): Promise<{ enabled: boolean; fixRounds: number }>;
  /** The default review model (`gitWorkflow.reviewModel`), or undefined when none is configured. */
  reviewModel(): Promise<{ providerId: string; modelId: string } | undefined>;
  collectDiff(scope: Scope): Promise<{ files: ChangeReviewFile[]; skipped: string[] }>;
  /** Runs the hidden read-only reviewer (`workspace/reviewChanges`, mode `plan-step`). */
  review(input: {
    target: PlanStepTarget;
    step: string;
    operationId: string;
    files: ChangeReviewFile[];
    modelSelection?: { providerId: string; modelId: string };
  }): Promise<ChangeReviewResult>;
  /** Posts text to the worker task's chat; true when the task accepted it. */
  sendFix(target: PlanStepTarget, text: string): Promise<boolean>;
  publish(record: PlanStepReviewRecord): void;
  now?: () => number;
  newId?: () => string;
  log?: (level: "info" | "warn", message: string, details?: Record<string, unknown>) => void;
}

interface Job {
  id: string;
  target: PlanStepTarget;
  step: string;
  scope: Scope;
  /** Fix requests sent so far. */
  round: number;
  fixRounds: number;
}

function workspaceKeyOf(workspace: { workspacePath: string; workspaceIdentity?: string }): string {
  return workspace.workspaceIdentity?.trim() || workspace.workspacePath;
}

export function createPlanStepReviewEngine(options: PlanStepReviewEngineOptions) {
  const now = options.now ?? (() => Date.now());
  let counter = 0;
  const newId = options.newId ?? (() => `${now().toString(36)}-${(counter += 1).toString(36)}`);
  const log = options.log ?? (() => {});
  const queues = new Map<string, Promise<unknown>>();
  /** Jobs whose fix request was accepted, waiting for the worker's next turn to end (by session). */
  const awaitingFix = new Map<string, Job[]>();

  function enqueue<T>(workspaceKey: string, task: () => Promise<T>): Promise<T> {
    const next = (queues.get(workspaceKey) ?? Promise.resolve()).then(task);
    queues.set(workspaceKey, next.catch(() => undefined));
    return next;
  }

  function publish(job: Pick<Job, "id" | "target" | "step" | "fixRounds">, round: number, fields: Omit<PlanStepReviewRecord, "id" | "at" | "taskId" | "workspacePath" | "workspaceIdentity" | "step" | "round" | "fixRounds">): void {
    try {
      options.publish({
        id: `${job.id}:${round}`,
        at: now(),
        taskId: job.target.sessionId,
        workspacePath: job.target.workspacePath,
        ...(job.target.workspaceIdentity ? { workspaceIdentity: job.target.workspaceIdentity } : {}),
        step: job.step.slice(0, 500),
        round,
        fixRounds: job.fixRounds,
        ...fields,
      });
    } catch (error) {
      log("warn", "plan step review publish failed", { error: error instanceof Error ? error.message : String(error) });
    }
  }

  async function runRound(job: Job): Promise<void> {
    const round = job.round;
    const say = (status: PlanStepReviewStatus, message: string, extra: { verdict?: PlanStepReviewVerdict; model?: { providerId: string; modelId: string }; sameModelAsWorker?: boolean; files?: ChangeReviewFile[] } = {}) =>
      publish(job, round, {
        status,
        message: message.slice(0, 2_000),
        ...(extra.model ? { model: extra.model } : {}),
        ...(extra.sameModelAsWorker === undefined ? {} : { sameModelAsWorker: extra.sameModelAsWorker }),
        ...(extra.verdict ? { verdict: extra.verdict } : {}),
        ...(extra.files ? { files: extra.files.map(({ path, patch }) => ({ path, patch })) } : {}),
      });
    say("reviewing", round === 0 ? "Reviewing the finished step." : `Reviewing the step again after fix request ${round} of ${job.fixRounds}.`);
    let files: ChangeReviewFile[];
    let skipped: string[];
    try {
      ({ files, skipped } = await options.collectDiff(job.scope));
    } catch (error) {
      log("warn", "plan step review diff failed", { error: error instanceof Error ? error.message : String(error) });
      say("failed", "Review failed: the step's changes could not be read.");
      return;
    }
    if (files.length === 0) {
      say("skipped", skipped.length > 0 ? `Nothing the reviewer can read changed in this step (${skipped.slice(0, 5).join("; ")}).` : "The step changed no files the reviewer can read.");
      return;
    }
    const reviewModel = await options.reviewModel().catch(() => undefined);
    let result: ChangeReviewResult;
    try {
      result = await options.review({
        target: job.target,
        step: job.step,
        operationId: `plan-step-${job.id}-${round}`,
        files,
        ...(reviewModel ? { modelSelection: reviewModel } : {}),
      });
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error);
      log("warn", "plan step review failed", { error: text });
      say("failed", `Review failed: ${text}`.slice(0, 600), { files });
      return;
    }
    // Defence in depth: the verdict is validated again here, so nothing but a valid verdict can approve.
    const checked = validatePlanStepReviewVerdict(result.planStepVerdict);
    if (!checked.ok) {
      log("warn", "plan step review verdict invalid", { reason: checked.error });
      say("failed", `Review failed: ${checked.error}`, { files, model: result.model });
      return;
    }
    const { verdict } = checked;
    const sameNote = result.sameModelAsWorker ? " Same model as the worker." : "";
    const extra = { verdict, model: result.model, ...(result.sameModelAsWorker === undefined ? {} : { sameModelAsWorker: result.sameModelAsWorker }), files };
    if (verdict.verdict === "approve") {
      say("approved", `Approved.${sameNote}${verdict.summary ? ` ${verdict.summary}` : ""}`, extra);
      return;
    }
    if (job.round >= job.fixRounds) {
      say("fix-rounds-exhausted", `Fix rounds exhausted (${job.fixRounds}); the reviewer still asks for changes.${sameNote}${verdict.summary ? ` ${verdict.summary}` : ""}`, extra);
      return;
    }
    const text = buildPlanStepFixRequest({ step: job.step, round: job.round + 1, fixRounds: job.fixRounds, summary: verdict.summary, findings: verdict.findings });
    const accepted = await options.sendFix(job.target, text).catch((error: unknown) => {
      log("warn", "plan step fix request failed", { error: error instanceof Error ? error.message : String(error) });
      return false;
    });
    if (!accepted) {
      say("changes-requested", `The reviewer asks for changes, but the task did not accept the fix request.${sameNote}`, extra);
      return;
    }
    job.round += 1;
    const waiting = awaitingFix.get(job.target.sessionId) ?? [];
    waiting.push(job);
    awaitingFix.set(job.target.sessionId, waiting);
    say("changes-requested", `Changes requested; fix request ${job.round} of ${job.fixRounds} sent to the task.${sameNote}${verdict.summary ? ` ${verdict.summary}` : ""}`, extra);
  }

  return {
    /** A plan step finished (reported by the plan-step commit engine). Never throws. */
    stepFinished(finished: FinishedPlanStep): Promise<void> {
      const workspaceKey = workspaceKeyOf(finished.target);
      return enqueue(workspaceKey, async () => {
        const settings = await options.settings(finished.target).catch(() => ({ enabled: false, fixRounds: 0 }));
        if (!settings.enabled) return;
        const job: Job = {
          id: newId(),
          target: finished.target,
          step: finished.title,
          scope: finished.scope ?? { root: "", prefix: "", baselineHead: "", paths: [] },
          round: 0,
          fixRounds: settings.fixRounds,
        };
        if (!finished.scope) {
          publish(job, 0, { status: "skipped", message: `Not reviewed: ${finished.reason ?? "the step's changes cannot be attributed."}` });
          return;
        }
        if (finished.scope.paths.length === 0) {
          publish(job, 0, { status: "skipped", message: "Not reviewed: the step changed nothing." });
          return;
        }
        await runRound(job);
      }).catch((error: unknown) => log("warn", "plan step review crashed", { error: error instanceof Error ? error.message : String(error) }));
    },
    /** A turn of the session ended; jobs whose fix request was accepted are reviewed again. */
    turnEnded(target: PlanStepTarget, succeeded: boolean): Promise<void> {
      const jobs = awaitingFix.get(target.sessionId);
      if (!jobs || jobs.length === 0) return Promise.resolve();
      awaitingFix.delete(target.sessionId);
      return enqueue(workspaceKeyOf(target), async () => {
        for (const job of jobs) {
          if (!succeeded) {
            publish(job, job.round, { status: "skipped", message: "The fix turn did not finish, so the step was not reviewed again." });
            continue;
          }
          await runRound(job);
        }
      }).catch((error: unknown) => log("warn", "plan step re-review crashed", { error: error instanceof Error ? error.message : String(error) }));
    },
    async idle(workspace: { workspacePath: string; workspaceIdentity?: string }): Promise<void> {
      await (queues.get(workspaceKeyOf(workspace)) ?? Promise.resolve());
    },
    forgetSession(sessionId: string): void {
      awaitingFix.delete(sessionId);
    },
  };
}
export type PlanStepReviewEngine = ReturnType<typeof createPlanStepReviewEngine>;

// ── The step's diff ──

const MAX_UNTRACKED_BYTES = 256 * 1024;

/**
 * The patches of the paths that changed inside a step's window: the working tree compared with the
 * HEAD recorded when the step started, so changes that were committed meanwhile (by the step commit or
 * by the agent) are included. New files that git does not know yet are rendered as added files.
 * Binary, too-large and unreadable files are skipped and named. Paths are relative to the project folder.
 */
export function createPlanStepDiffCollector(git: GitCommandProvider = createGitCommandProvider()) {
  return async (scope: Scope): Promise<{ files: ChangeReviewFile[]; skipped: string[] }> => {
    const files: ChangeReviewFile[] = [];
    const skipped: string[] = [];
    let total = 0;
    const display = (path: string) => (scope.prefix && path.startsWith(scope.prefix) ? path.slice(scope.prefix.length) : path);
    const untrackedResult = await git.run({
      cwd: scope.root,
      args: ["ls-files", "--others", "--exclude-standard", "-z", "--", ...scope.paths.map((path) => `:(literal)${path}`)],
      timeoutMs: 30_000,
      maxOutputBytes: 4 * 1024 * 1024,
    });
    const untracked = new Set(untrackedResult.exitCode === 0 ? untrackedResult.stdout.split("\0").filter(Boolean) : []);
    for (const path of scope.paths) {
      if (files.length >= PLAN_STEP_REVIEW_MAX_FILES) {
        skipped.push(`${display(path)}: file limit`);
        continue;
      }
      let patch: string;
      if (untracked.has(path)) {
        const full = join(scope.root, path);
        const info = await lstat(full).catch(() => null);
        if (!info || !info.isFile()) {
          skipped.push(`${display(path)}: not a file`);
          continue;
        }
        if (info.size > MAX_UNTRACKED_BYTES) {
          skipped.push(`${display(path)}: too large`);
          continue;
        }
        const buffer = await readFile(full).catch(() => null);
        if (!buffer || buffer.includes(0)) {
          skipped.push(`${display(path)}: binary`);
          continue;
        }
        const lines = buffer.toString("utf8").split("\n");
        if (lines[lines.length - 1] === "") lines.pop();
        patch = `diff --git a/${path} b/${path}\nnew file mode 100644\n--- /dev/null\n+++ b/${path}\n@@ -0,0 +1,${lines.length} @@\n${lines.map((line) => `+${line}`).join("\n")}\n`;
      } else {
        const result = await git.run({
          cwd: scope.root,
          args: ["diff", "--no-ext-diff", "--no-color", "--no-renames", scope.baselineHead, "--", `:(literal)${path}`],
          timeoutMs: 30_000,
          maxOutputBytes: 4 * 1024 * 1024,
        });
        if (result.exitCode !== 0 || result.timedOut) {
          skipped.push(`${display(path)}: unreadable`);
          continue;
        }
        patch = result.stdout;
        if (!patch.trim()) continue;
        if (/^Binary files /mu.test(patch) || /^GIT binary patch/mu.test(patch)) {
          skipped.push(`${display(path)}: binary`);
          continue;
        }
      }
      if (patch.length > CHANGE_REVIEW_MAX_FILE_PATCH_CHARS) {
        skipped.push(`${display(path)}: too large`);
        continue;
      }
      if (total + patch.length > CHANGE_REVIEW_MAX_TOTAL_PATCH_CHARS) {
        skipped.push(`${display(path)}: size limit`);
        continue;
      }
      total += patch.length;
      files.push({ path: display(path), patch });
    }
    return { files, skipped };
  };
}
