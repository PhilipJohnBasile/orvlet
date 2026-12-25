import { readContextRecovery } from "./contextOperationRecovery.js";
/* eslint-disable max-lines -- the scheduler utility process is one entry file (claim, dispatch, settle, shutdown); its VM tests load it whole. */
// The permanent cron scheduler process: forked by the desktop main via electronUtilityProcess.fork.
// Responsibilities (the main program is tasks-index:
//   - Claiming automations due in tasks-index; assignment termination (AutomationRepo.claimDue: BEGIN IMMEDIATE + running 0→1)
//   - Claiming manual runs in automation_runs; manually triggering accumulates run_count without advancing next_run_at / max_runs / lifecycle
//   - Maintaining the dispatch system: misfire skipping, single-flight recognition, successful settlement, and avoiding repeated retries on failure
//   - Returning the expiry request to main (main forwards it to the workspace host again via CronRun to execute createTask+sendPrompt)
//   - Receiving main's acknowledgement and writing back automation + automation_runs
// This process only writes tasks-index and does not touch UI / agent runtime; createTask is implemented by the host side.

import {
  AUTOMATION_BUDGET_UNREADABLE_ERROR,
  AUTOMATION_MISSED_ASLEEP_REASON, AUTOMATION_MISSED_EXPIRED_REASON,
  AUTOMATION_MISSED_REMOTE_REASON,
  isImmediateAutomationTrigger,
  parseAutomationRunId,
  type OrvletAutomation,
  type OrvletAutomationTrigger,
  type OrvletAutomationRun,
} from "@orvlet/shared/automation-types";
import { automationTriggerForcesAskMode } from "@orvlet/shared/automation-event-trigger";
import { resolveWorkspaceKey } from "@orvlet/shared/workspace-key";
import {
  AutomationRepo,
  computeAutomationNextRunAt,
  createAutomationEventMonitor,
  createCliCommentSource,
  createGitHubService,
  COMMENT_COMMAND_TASK_MODE,
  createPullRequestWatchStore,
  decideMissedAutomationRun,
  decideOverlapSkip,
  isOneShotAutomation,
  resolveAutomationRunPrompt,
  automationEventTaskTitle,
  type AutomationEventFire,
  type AutomationEventMonitor,
} from "@orvlet/services/automation-scheduler";
import type { MainToSchedulerMessage, SchedulerToMainMessage } from "./schedulerProtocol.js";
import { createSchedulerWebhookSecrets, schedulerHostPorts, githubWebhookMonitorPorts, githubWebhookClaimOptions } from "./automationWebhookSecretBridge.js";
import { settleManualClaimForDispatchResult } from "./manualClaimRelease.js";
import { createUpcomingRunsReporter } from "./nextRun.js";
import { createIdleTaskTickGate, decideClaimedRun as decideClaimedRunWith, idleTaskAwareMode, orderIdleTasksBySubmission } from "./idleTaskScheduling.js";

/** Intermediate query: the smallest cron particle is one minute; a 20s query interval is sufficiently timely and low-cost. */
const POLL_INTERVAL_MS = 20_000;
// Missed occurrences (more than MISFIRE_GRACE_MS late: asleep, closed, busy) follow the automation's
// catch-up policy (specs/scheduled-tasks.md): run once now, skip, or skip and ask.

const { parentPort } = process;
const webhookSecretBridge = createSchedulerWebhookSecrets(parentPort);

type InFlight = {
  automationId: string;
  workspaceKey: string;
  trigger: OrvletAutomationTrigger;
};

const repo = new AutomationRepo();
/** runId → The following is written; and then main Returns after reimbursement. scheduler Restart when lost claimDue The Zombie is recycled. */
const inFlight = new Map<string, InFlight>();

// ---- Working time ( off-peak)----

let ticking = false;
let tickRequested = false;
let schedulerReady = false;
let disposed = false;
let disposePromise: Promise<void> | null = null;
let pollTimer: ReturnType<typeof setInterval> | null = null;
/** Event triggers (specs/automation-triggers.md): detected here so two windows never fire twice. */
let eventMonitor: AutomationEventMonitor | null = null;
let eventSyncInFlight = false;

function log(level: "info" | "warn" | "error", message: string): void {
  parentPort?.postMessage({ type: "scheduler-log", level, message } satisfies SchedulerToMainMessage);
  // The bottom: parentPort Not available (no available) utilityProcess It remains a trace during the operation.
  if (!parentPort) {
    // eslint-disable-next-line no-console -- scheduler Drop the bottom
    console[level === "error" ? "error" : "log"](`[scheduler] ${message}`);
  }
}

/** Date of delivery: priority next_run_at (No change during the test period, guaranteed runId Stable and Returning retry_at / now. */
function resolveScheduledAt(automation: OrvletAutomation, now: number): number {
  return automation.nextRunAt ?? automation.retryAt ?? now;
}

const reportNextRun = createUpcomingRunsReporter({ list: () => repo.list(), computeNext: (automation, after) => computeAutomationNextRunAt(automation, after), post: (runs) => parentPort?.postMessage({ type: "scheduler-upcoming-runs", runs } satisfies SchedulerToMainMessage) }); // Waking the Mac (specs/scheduled-tasks.md).
function buildRunId(automationId: string, scheduledAt: number): string {
  return `${automationId}:${scheduledAt}`;
}

async function tick(): Promise<void> {
  if (disposed || !schedulerReady || ticking) return;
  ticking = true;
  try {
    do {
      tickRequested = false;
      try {
        const now = Date.now();
        const claimed = orderIdleTasksBySubmission(await repo.claimDue(now));
        // Idle-time tasks start one per tick, oldest first (specs/idle-time-tasks.md).
        const idleTaskGate = createIdleTaskTickGate(now);
        // One run that fails to dispatch must not hold back the others or the manual runs.
        for (const automation of claimed) {
          const waiting = idleTaskGate(automation, buildRunId(automation.automationId, resolveScheduledAt(automation, now)));
          await (waiting ? repo.deferClaimedRun(waiting) : handleClaimed(automation, now)).catch((error: unknown) => settleThrownDispatch(automation, attempt(() => scheduledRunId(automation, now)), false, error, now));
        }
        for (const manualRun of await repo.claimManualRuns(now)) {
          await handleClaimedManual(manualRun.automation, manualRun.run).catch((error: unknown) =>
            settleThrownDispatch(manualRun.automation, manualRun.run.runId, true, error, now),
          );
        }
      } catch (error) {
        log("error", `tick failed: ${error instanceof Error ? error.message : String(error)}`);
      }
      await reportNextRun().catch((error: unknown) => log("warn", `next run report failed: ${String(error)}`));
      // A wake requested during this round (tickRequested) runs right after it instead of 20 s later.
    } while (tickRequested && !disposed);
  } finally {
    ticking = false;
  }
}

/** A dispatch that threw: logged and its run settled as failed (specs/scheduled-tasks.md "Ownership"). */
async function settleThrownDispatch(automation: OrvletAutomation, runId: string | undefined, manual: boolean, error: unknown, now: number): Promise<void> {
  const message = `Dispatch failed: ${error instanceof Error ? error.message : String(error)}`;
  log("error", `${message} automation=${automation.automationId} runId=${runId ?? "none"}`);
  if (runId) inFlight.delete(runId);
  try {
    if (runId) await repo.markRunDispatch({ runId, dispatchStatus: "failed_to_dispatch", error: message });
    // A stored schedule that no longer parses cannot be retried: it fails for good instead of holding the tick.
    const nextRunAt = manual ? null : attempt(() => computeAutomationNextRunAt(automation, now));
    if (manual && runId) await repo.releaseManualClaim(automation.automationId, automation.workspaceKey, runId);
    else await repo.markDispatchFailed(automation.automationId, { failedAt: now, error: message, kind: nextRunAt === undefined ? "permanent" : "transient", nextRunAt: nextRunAt ?? null });
  } catch (settleError) {
    log("error", `settling a failed dispatch failed automation=${automation.automationId}: ${String(settleError)}`);
  }
}

// Undefined when the stored schedule no longer parses.
const attempt = <T,>(read: () => T): T | undefined => { try { return read(); } catch { return undefined; } };

function requestTick(): void {
  if (disposed) return;
  if (!schedulerReady || ticking) {
    tickRequested = true;
    return;
  }
  void tick();
}

/** An idle-time task has no promised time, so it is never "missed" (specs/idle-time-tasks.md). */
const decideClaimedRun = (automation: OrvletAutomation, now: number) => decideClaimedRunWith(automation, now, decideMissedAutomationRun);

/** The run id a claimed scheduled automation dispatches under (also used to settle a thrown dispatch). */
function scheduledRunId(automation: OrvletAutomation, now: number): string {
  const decision = decideClaimedRun(automation, now);
  return buildRunId(automation.automationId, decision.kind === "catch-up" ? decision.scheduledAt : resolveScheduledAt(automation, now));
}

async function handleClaimed(automation: OrvletAutomation, now: number): Promise<void> {
  const recovery=await readContextRecovery(repo,automation.automationId);
  if(recovery){
    inFlight.set(recovery.request.runId,{automationId:automation.automationId,workspaceKey:recovery.workspaceKey,trigger:recovery.trigger});
    parentPort?.postMessage(recovery.request);return;
  }
  const decision = decideClaimedRun(automation, now);
  const scheduledAt = decision.kind === "catch-up" ? decision.scheduledAt : resolveScheduledAt(automation, now);
  const runId = buildRunId(automation.automationId, scheduledAt);
  const workspaceKey = resolveWorkspaceKey({
    workspacePath: automation.workspacePath,
    workspaceIdentity: automation.workspaceIdentity,
  });

  if (decision.kind === "skip") {
    // A one-shot automation is finalized; a recurring one moves to its next occurrence from now.
    await repo.skipAndReschedule({
      automationId: automation.automationId,
      runId,
      workspaceKey,
      scheduledAt,
      reason: decision.expired ? AUTOMATION_MISSED_EXPIRED_REASON : AUTOMATION_MISSED_ASLEEP_REASON,
      skipKind: decision.expired ? "expired" : "asleep",
      nextRunAt: decision.nextRunAt,
      finalize: decision.finalize,
      markMissed: decision.markMissed,
      missedRunAt: decision.missedRunAt,
    });
    log(
      "info",
      `skip missed window automation=${automation.automationId} scheduledAt=${scheduledAt}${decision.finalize ? " finalized=one-shot" : ""}${decision.markMissed ? " ask=1" : ""}${decision.expired ? " expired=1" : ""}`,
    );
    return;
  }
  if (decision.kind === "catch-up") log("info", `catch up missed run automation=${automation.automationId} scheduledAt=${scheduledAt} missedFrom=${automation.nextRunAt}`);

  // A due time that finds the previous run still going, or too many scheduled runs going, is recorded as
  // a skipped run with its reason and the next time is computed from now (ledger row 1781).
  const overlap = await overlapSkipFor(automation);
  if (overlap) {
    await repo.skipAndReschedule({
      automationId: automation.automationId,
      runId,
      workspaceKey,
      scheduledAt,
      reason: overlap.reason,
      skipKind: overlap.kind,
      nextRunAt: attempt(() => computeAutomationNextRunAt(automation, now)) ?? null,
    });
    log("info", `skip due time: ${overlap.kind} automation=${automation.automationId} scheduledAt=${scheduledAt}`);
    return;
  }

  // Ordinary shipping: first falling/update run The account ( claimed), send the request back main.
  await repo.upsertRunClaimed({
    runId,
    automationId: automation.automationId,
    workspaceKey,
    scheduledAt,
    trigger: "schedule",
    // The original intention is dispatch request First time, effective selection of the goal Host Fixed; not frozen in advance.
  });
  inFlight.set(runId, {
    automationId: automation.automationId,
    workspaceKey,
    trigger: "schedule",
  });
  if (await refuseUnreadableBudget(automation, runId)) return;
  const run = await repo.getRun(runId);
  await postDispatchRequest(automation, runId, run?.modelSelection);
  // specs/scheduled-tasks.md "Catch-up notification": main tells the user a catch-up run started.
  if (decision.kind === "catch-up") parentPort?.postMessage({ type: "scheduler-catch-up-started", automationId: automation.automationId, title: automation.title, scheduledAt } satisfies SchedulerToMainMessage);
}

/** The skip decision for a due scheduled time (ledger row 1781); the rules live in services. */
async function overlapSkipFor(automation: OrvletAutomation) {
  return decideOverlapSkip(automation, {
    forAutomation: await repo.countGoingRuns(automation.automationId),
    total: await repo.countGoingRuns(),
  });
}

/**
 * Fail closed (specs/model-cost-and-budgets.md "Automation budget"): an automation whose stored budget
 * cannot be read is never run without it. The run is settled as a permanent dispatch failure with an
 * error the user sees; a scheduled automation is turned off until the user sets its budget again.
 */
async function refuseUnreadableBudget(automation: OrvletAutomation, runId: string): Promise<boolean> {
  if (!automation.budgetUnreadable) return false;
  log("warn", `automation not run: its budget could not be read automation=${automation.automationId} runId=${runId}`);
  await settleDispatchResult({
    type: "cron-dispatch-result",
    runId,
    ok: false,
    error: AUTOMATION_BUDGET_UNREADABLE_ERROR,
    failureKind: "permanent",
  });
  return true;
}

async function postDispatchRequest(
  automation: OrvletAutomation,
  runId: string,
  fixedSelection?: OrvletAutomationRun["modelSelection"],
  promptContext?: string,
  title?: string,
): Promise<void> {
  // The prompt is the task's SKILL.md when it exists (ledger row 1781), else the stored prompt.
  const basePrompt = await resolveAutomationRunPrompt(automation);
  // Comments, pull requests, watcher reports and webhooks: always a new task in Ask before changes
  // (specs/automation-triggers.md).
  const forcedAsk = automationTriggerForcesAskMode(automation.eventTrigger?.kind);
  // An idle-time task runs unattended: only Plan or Ask before changes (specs/idle-time-tasks.md).
  const mode = forcedAsk ? COMMENT_COMMAND_TASK_MODE : idleTaskAwareMode(automation, automation.mode);
  const request: SchedulerToMainMessage = {
    type: "cron-dispatch-request",
    automationId: automation.automationId,
    runId,
    prompt: promptContext ? `${basePrompt}\n\n${promptContext}` : basePrompt,
    ...(title ? { title } : {}),
    ...(automation.targetTaskId && !forcedAsk ? { targetTaskId: automation.targetTaskId } : {}),
    ...((fixedSelection ?? automation.modelSelection)
      ? { modelSelection: fixedSelection ?? automation.modelSelection }
      : {}),
    ...(mode ? { mode } : {}),
    workspacePath: automation.workspacePath,
    ...(automation.workspaceIdentity ? { workspaceIdentity: automation.workspaceIdentity } : {}),
  };
  parentPort?.postMessage(request);
}

async function handleClaimedManual(
  automation: OrvletAutomation,
  run: OrvletAutomationRun,
): Promise<void> {
  inFlight.set(run.runId, {
    automationId: automation.automationId,
    workspaceKey: resolveWorkspaceKey({
      workspacePath: automation.workspacePath,
      workspaceIdentity: automation.workspaceIdentity,
    }),
    trigger: "manual",
  });
  if (await refuseUnreadableBudget(automation, run.runId)) return;
  await postDispatchRequest(automation, run.runId, run.modelSelection);
}

// ---- Event triggers ----

async function handleEventFire(fire: AutomationEventFire): Promise<boolean> {
  // The same single-flight claim as Run now; an automation that is already running drops the event
  // (a comment-command trigger keeps its cursor and retries the comment at its next poll).
  const claimed = await repo.runNow(fire.automation.automationId, {
    now: Date.now(),
    eventTrigger: fire.trigger,
    ...githubWebhookClaimOptions(fire),
  }, fire.automation.workspaceKey);
  if (!claimed) {
    log("info", `event dropped: automation already running automation=${fire.automation.automationId} trigger=${fire.trigger}`);
    return false;
  }
  inFlight.set(claimed.run.runId, {
    automationId: claimed.automation.automationId,
    workspaceKey: claimed.automation.workspaceKey,
    trigger: fire.trigger,
  });
  log("info", `event run claimed automation=${fire.automation.automationId} trigger=${fire.trigger} runId=${claimed.run.runId}`);
  if (await refuseUnreadableBudget(claimed.automation, claimed.run.runId)) return true;
  await postDispatchRequest(
    claimed.automation,
    claimed.run.runId,
    claimed.run.modelSelection,
    fire.context,
    automationEventTaskTitle(claimed.automation.title, fire.summary),
  );
  return true;
}

function syncEventTriggers(): void {
  if (disposed || !schedulerReady || !eventMonitor || eventSyncInFlight) return;
  eventSyncInFlight = true;
  // GitHub polls can take seconds; they never hold up the schedule tick.
  void repo
    .listEventAutomations()
    .then((entries) => eventMonitor?.sync(entries))
    .catch((error) => {
      log("error", `event trigger sync failed: ${error instanceof Error ? error.message : String(error)}`);
    })
    .finally(() => {
      eventSyncInFlight = false;
    });
}

// ---- Delivery of task ----

async function settleDispatchResult(
  msg: Extract<MainToSchedulerMessage, { type: "cron-dispatch-result" }>,
): Promise<void> {
  const context = inFlight.get(msg.runId);
  inFlight.delete(msg.runId);
  const now = Date.now();
  // from runId Returns automationId (context when lost, as scheduler receive a late report after restarting).
  const automationId = context?.automationId ?? msg.runId.split(":")[0]!;
  const workspaceKey = context?.workspaceKey;
  const trigger: OrvletAutomationTrigger =
    context?.trigger ?? parseAutomationRunId(msg.runId)?.trigger ?? "schedule";
  const settleManualClaim = async (ok: boolean): Promise<void> => {
    await settleManualClaimForDispatchResult({
      repo,
      automationId,
      runId: msg.runId,
      workspaceKey,
      ok,
      logError: (message) => log("error", message),
    });
  };

  if (!msg.ok && msg.failureKind === "uncertain") {
    await repo.retainContextRecovery(automationId,msg.runId,now);
    return;
  }
  if (msg.ok) {
    if (isImmediateAutomationTrigger(trigger)) {
      await repo.markManualRunDispatched({ runId: msg.runId, sessionId: msg.sessionId ?? null, dispatchedAt: now });
      await settleManualClaim(true);
      return;
    }
    const contextOperation=await repo.getContextOperation(msg.runId);
    if(!contextOperation)await repo.markRunDispatch({ runId: msg.runId, dispatchStatus: "dispatched", sessionId: msg.sessionId ?? null });
    const automation = await repo.get(automationId);
    const nextRunAt = automation ? computeAutomationNextRunAt(automation, now) : null;
    await repo.markDispatched(automationId, { dispatchedAt: now, nextRunAt, ...(contextOperation ? {contextOperationId:msg.runId}: {}) });
    return;
  }
  if (msg.failureKind === "deferred" && !isImmediateAutomationTrigger(trigger)) {
    // Bot research waits until the user is away (specs/dots.md): the occurrence moves to retryAt.
    // An idle-time task's reason is shown in its queue (specs/idle-time-tasks.md).
    await repo.deferClaimedRun({ automationId, runId: msg.runId, nextRunAt: msg.retryAt ?? now + 300_000, ...(msg.error ? { waitReason: msg.error } : {}) });
    return;
  }
  if (msg.failureKind === "missed" && !isImmediateAutomationTrigger(trigger)) {
    // A remote workspace whose Host is not connected (specs/scheduled-tasks.md "Remote workspaces"):
    // recorded as missed, no dispatch retries; the next occurrence is computed from now.
    const automation = await repo.get(automationId);
    const finalize = automation ? isOneShotAutomation(automation) : true;
    await repo.skipAndReschedule({
      automationId,
      runId: msg.runId,
      workspaceKey: workspaceKey ?? automation?.workspaceKey ?? "",
      scheduledAt: parseAutomationRunId(msg.runId)?.scheduledAt ?? null,
      reason: AUTOMATION_MISSED_REMOTE_REASON,
      skipKind: "remote",
      nextRunAt: automation && !finalize ? computeAutomationNextRunAt(automation, now) : null,
      finalize,
      markMissed: automation?.catchUpPolicy === "ask",
    });
    log("info", `missed: remote host not connected automation=${automationId} runId=${msg.runId}`);
    return;
  }
  await repo.markRunDispatch({
    runId: msg.runId,
    dispatchStatus: "failed_to_dispatch",
    error: msg.error ?? "dispatch failed",
  });
  if (isImmediateAutomationTrigger(trigger)) {
    await settleManualClaim(false);
    return;
  }
  const kind = msg.failureKind === "permanent" ? "permanent" : "transient";
  await repo.markDispatchFailed(automationId, {
    failedAt: now,
    error: msg.error ?? "dispatch failed",
    kind,
    // transient After the upper limit, the cycle task is jumping down to a normal one next_run_at.
    nextRunAt: await repo
      .get(automationId)
      .then((automation) => (automation ? computeAutomationNextRunAt(automation, now) : null)),
  });
}

function dispose(): Promise<void> {
  return (disposePromise ??= (async () => {
    disposed = true;
    webhookSecretBridge.dispose();
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = null;
    await eventMonitor?.dispose();
    eventMonitor = null;
    // Release claims that are still in flight so restart need not wait for stale-claim recovery.
    for (const [runId, context] of inFlight) {
      try {
        if (isImmediateAutomationTrigger(context.trigger)) {
          await repo.releaseManualClaim(context.automationId, context.workspaceKey, runId);
        } else {
          await repo.releaseClaim(context.automationId);
        }
      } catch {
        // Claim release is best effort during shutdown.
      }
    }
    inFlight.clear();
    try { repo.close(); } catch { /* Storage cleanup is best effort during shutdown. */ }
    process.exit(0);
  })());
}

parentPort?.on("message", (event: Electron.MessageEvent) => {
  const msg = event.data as MainToSchedulerMessage;
  if (!msg || typeof msg !== "object") return;
  if (msg.type === "scheduler-dispose") {
    void dispose();
    return;
  }
  if (msg.type === "cron-dispatch-result") {
    void settleDispatchResult(msg)
      .then(() => {
        // manual run Maybe because of the same automation There is a sentence on the way and is not recognised for a while.
        // The previous round of release single-flight Lock after initiation tick, Avoid waiting again 20 Secondary Question.
        requestTick();
      })
      .catch((error) => {
        log(
          "error",
          `settle dispatch result failed runId=${msg.runId}: ${error instanceof Error ? error.message : String(error)}`,
        );
      });
    return;
  }
  if (msg.type === "scheduler-wake") {
    log("info", `manual run wake requested automation=${msg.automationId}`);
    requestTick();
    // An edited automation may have a new event trigger; reconcile watchers now.
    syncEventTriggers();
  }
  if (msg.type === "scheduler-slack-channel-message") void eventMonitor?.handleSlackChannelMessage(msg.event);
});

async function main(): Promise<void> {
  await repo.ensureReady();
  schedulerReady = true;
  log("info", "cron scheduler started");
  const pullRequestWatchStore = createPullRequestWatchStore();
  eventMonitor = createAutomationEventMonitor({
    // GitHub CLI only in this process (specs/automation-triggers.md "GitHub polling").
    github: createGitHubService(),
    // gh / glab, read requests only (specs/automation-triggers.md "Tasks from comments").
    comments: createCliCommentSource(),
    ...schedulerHostPorts(webhookSecretBridge, repo), // state, and Linear label reads through the local Host (specs/linear-issue-tasks.md)
    onFire: handleEventFire,
    readPollIntervalSeconds: async () => (await pullRequestWatchStore.read()).settings.pollIntervalSeconds,
    // Loopback only, and only while an enabled automation uses it (specs/automation-triggers.md "Local webhook").
    githubWebhook: githubWebhookMonitorPorts(webhookSecretBridge, repo),
    readWebhookPort: async () => (await pullRequestWatchStore.read()).settings.webhookPort,
    log: (level, message) => log(level, message),
  });
  requestTick();
  syncEventTriggers();
  pollTimer = setInterval(() => { requestTick(); syncEventTriggers(); }, POLL_INTERVAL_MS);
}

void main().catch((error) => {
  log(
    "error",
    `scheduler bootstrap failed: ${error instanceof Error ? error.message : String(error)}`,
  );
  process.exit(1);
});
