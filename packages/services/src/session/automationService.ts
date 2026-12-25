import type {
  OrvletAutomation,
  OrvletAutomationCreateParams,
  OrvletAutomationRun,
  OrvletAutomationUpdateParams,
} from "@orvlet/shared";
import { resolveWorkspaceKey } from "@orvlet/shared";
import {
  assertValidAutomationScheduleRule,
  InvalidAutomationMaxRunsUpdateError,
  InvalidAutomationRelativeDelayError,
  InvalidCronExprError,
  planScheduleModeChange,
  planSpecialScheduleCreate,
} from "#src/session/automationScheduleRules.js";
export { InvalidAutomationRecurrenceError, InvalidCronExprError } from "#src/session/automationScheduleRules.js";
import { buildEventTriggerCreate, buildEventTriggerUpdate } from "#src/session/automationEventTriggerRules.js";
import { AutomationRepo } from "#src/session/automationRepo.js";
import {
  automationSkillPath,
  defaultAutomationSkillRoot,
  readAutomationSkillPrompt,
  removeAutomationSkillFile,
  writeAutomationSkillFile,
} from "#src/session/automationSkillFile.js";
import { buildIdleTaskCreate } from "#src/session/automationIdleTask.js";
import {
  assertValidAutomationIntervalCarrier,
  forceIntervalCarrierRecurring,
} from "#src/session/automationIntervalCarrier.js";
export { InvalidAutomationIntervalCarrierError } from "#src/session/automationIntervalCarrier.js";
import {
  buildIntervalScheduleRule,
  buildRelativeDelaySchedule,
  computeInitialAutomationNextRunAt,
  computeAutomationNextRunAt,
  inferMinuteIntervalScheduleRule,
  isValidCronExpr,
  scheduleRuleDefinition,
} from "#src/session/automationCron.js";

/** Writing/Examples of operation workspace to be used; to be used workspace Separation of the exam. */
interface AutomationWorkspaceScope {
  workspacePath: string;
  workspaceIdentity?: string;
}

/** scope → workspaceKey; The lack of return undefined (Not filtering, but filtering scheduler/host by trans workspace to use). */
function resolveScopeKey(scope?: AutomationWorkspaceScope): string | undefined {
  if (!scope?.workspacePath) return undefined;
  return resolveWorkspaceKey({
    workspacePath: scope.workspacePath,
    workspaceIdentity: scope.workspaceIdentity,
  });
}

/**
 * Automation management service: handles cron parsing, nextRunAt calculation, and lifecycle management.
 */
export class AutomationService {
  constructor(
    private readonly repo: AutomationRepo = new AutomationRepo(),
    /** Folder of the tasks' SKILL.md files (ledger row 1781); tests give a temporary one. */
    private readonly skillRoot: string = defaultAutomationSkillRoot(),
  ) {}

  /** Keeps the task's SKILL.md in step with its stored prompt (best effort: a missing folder never blocks a save). */
  private async syncSkillFile(automation: OrvletAutomation): Promise<OrvletAutomation> {
    try {
      await writeAutomationSkillFile(this.skillRoot, automation);
    } catch {
      return automation;
    }
    return { ...automation, skillFilePath: automationSkillPath(this.skillRoot, automation.automationId) };
  }

  /** The automation as the user sees it: SKILL.md wins over the stored prompt when the file exists. */
  private async withSkillFile(automation: OrvletAutomation): Promise<OrvletAutomation> {
    const fromFile = await readAutomationSkillPrompt(this.skillRoot, automation.automationId);
    if (fromFile === undefined) return automation;
    return { ...automation, prompt: fromFile, skillFilePath: automationSkillPath(this.skillRoot, automation.automationId) };
  }

  async create(params: OrvletAutomationCreateParams): Promise<OrvletAutomation> {
    const created = await this.createStored(params);
    return this.syncSkillFile(created);
  }

  private async createStored(params: OrvletAutomationCreateParams): Promise<OrvletAutomation> {
    // An idle-time task (specs/idle-time-tasks.md): one-shot, due at once, admitted by the Host.
    if (params.idleConditions !== undefined) return this.repo.create(...buildIdleTaskCreate(params));
    const eventCreate = buildEventTriggerCreate(params); // no schedule: next_run_at stays NULL
    if (eventCreate) return this.repo.create(eventCreate, { nextRunAt: null });
    const createdAt = Date.now();
    // Manual trigger (ledger row 1781) or an RFC 5545 recurrence rule (ledger row 1905) instead of cron.
    const special = planSpecialScheduleCreate(params, createdAt);
    if (special) return this.repo.create(special.params, special.options);
    const relativeDelayMinutes = params.relativeDelayMinutes;
    if (
      relativeDelayMinutes !== undefined &&
      (!Number.isInteger(relativeDelayMinutes) ||
        relativeDelayMinutes < 1 ||
        relativeDelayMinutes > 525_600)
    ) {
      throw new InvalidAutomationRelativeDelayError("Enter a whole number from 1 to 525,600 minutes.");
    }
    if (relativeDelayMinutes !== undefined && params.recurring) {
      throw new InvalidAutomationRelativeDelayError("Turn off recurring runs to use a one-time delay.");
    }
    if (relativeDelayMinutes !== undefined && params.maxRuns !== undefined) {
      throw new InvalidAutomationRelativeDelayError("Remove the run limit to use a one-time delay.");
    }
    if (relativeDelayMinutes !== undefined && params.scheduleRule) {
      throw new InvalidAutomationRelativeDelayError("Choose either a one-time delay or a custom schedule.");
    }
    const intervalUnit = params.intervalUnit;
    const interval = params.interval;
    assertValidAutomationIntervalCarrier({
      intervalUnit,
      interval,
      scheduleRule: params.scheduleRule,
      relativeDelayMinutes,
      recurring: params.recurring,
      maxRuns: params.maxRuns,
    });
    // carrier Only for this time, it is not available repository Create undefined persistence field.
    const {
      relativeDelayMinutes: _relativeDelayMinutes,
      intervalUnit: _intervalUnit,
      interval: _interval,
      ...persistedParams
    } = params;
    // Normalize relative schedule times against Date.now() rather than relying on model-generated relative crons.
    const relativeNormalizedParams =
      relativeDelayMinutes === undefined
        ? persistedParams
        : {
            ...persistedParams,
            ...buildRelativeDelaySchedule(relativeDelayMinutes, createdAt),
            recurring: false,
          };
    // Session Custom Repeat carrier to be unified: take intervalUnit+interval + compatible cron Formed into authority scheduleRule,
    // The real gap scheduleRule to carry, cronExpr It is only to show. less than unk greater thanpoint using the server real time creation (with relativeDelay).
    const normalizedParams =
      intervalUnit !== undefined && interval !== undefined
        ? {
            ...relativeNormalizedParams,
            // carrier It has to be looped indefinitely, avoiding the old client / Internal calls write the first shipping is about to complete the contradictory state.
            recurring: true,
            maxRuns: undefined,
            scheduleRule: buildIntervalScheduleRule(
              intervalUnit,
              interval,
              relativeNormalizedParams.cronExpr,
              createdAt,
            ),
          }
        : relativeNormalizedParams;
    if (!isValidCronExpr(normalizedParams.cronExpr)) {
      throw new InvalidCronExprError(normalizedParams.cronExpr);
    }
    // computeScheduleRuleNextRunAt It was quietly modified interval=0, and returned in a very large distance null,
    // The non-regulatory rules are permanent active. Before writing the library must be rejected in the field level, not dependent on UI The selector is down.
    if (normalizedParams.scheduleRule) {
      assertValidAutomationScheduleRule(normalizedParams.scheduleRule);
    }
    // Standard */N cron expressions align to clock intervals (e.g. creating "every 10m" at 11:46 fires at 11:50).
    // An interval schedule rule anchors to the creation timestamp for rolling intervals.
    const scheduleRule = normalizedParams.scheduleRule
      ? { ...normalizedParams.scheduleRule, anchorAt: createdAt }
      : inferMinuteIntervalScheduleRule(normalizedParams.cronExpr, createdAt);
    const createParams = scheduleRule ? { ...normalizedParams, scheduleRule } : normalizedParams;
    // Five points cron No year; one-time fixed monthly day task if you just missed the target minute in the process of creation,
    // Normal nextRun The first calculation will only compensate for less than a minute of minutes of error, and the old goal has been refused before writing the book.
    const nextRunAt = computeInitialAutomationNextRunAt(createParams, createdAt);
    const endedBeforeFirstRun =
      createParams.endAt !== undefined && (nextRunAt ?? Infinity) > createParams.endAt;
    return this.repo.create(createParams, {
      nextRunAt: endedBeforeFirstRun ? null : nextRunAt,
      ...(endedBeforeFirstRun ? { lifecycleStatus: "completed" as const } : {}),
    });
  }

  async list(scope?: {
    workspacePath?: string;
    workspaceIdentity?: string;
  }): Promise<OrvletAutomation[]> {
    return Promise.all((await this.repo.list(scope)).map((automation) => this.withSkillFile(automation)));
  }

  async hasTaskBinding(scope: {
    workspacePath: string;
    workspaceIdentity?: string;
    targetTaskId: string;
  }): Promise<boolean> {
    return this.repo.hasTaskBinding(scope);
  }

  async get(
    automationId: string,
    scope?: AutomationWorkspaceScope,
  ): Promise<OrvletAutomation | null> {
    const automation = await this.repo.get(automationId, resolveScopeKey(scope));
    return automation ? this.withSkillFile(automation) : null;
  }

  async update(
    automationId: string,
    params: OrvletAutomationUpdateParams,
    scope?: AutomationWorkspaceScope,
  ): Promise<OrvletAutomation | null> {
    const updated = await this.updateStored(automationId, params, scope);
    if (!updated) return null;
    // A new prompt (the editor, or the agent's automation tools) is written to SKILL.md; otherwise
    // the file's own text, which the user may have edited, is what the caller sees.
    return params.prompt !== undefined ? this.syncSkillFile(updated) : this.withSkillFile(updated);
  }

  private async updateStored(
    automationId: string,
    params: OrvletAutomationUpdateParams,
    scope?: AutomationWorkspaceScope,
  ): Promise<OrvletAutomation | null> {
    const workspaceKey = resolveScopeKey(scope);
    const existing = await this.repo.get(automationId, workspaceKey);
    if (!existing) return null;

    // Event triggers replace the schedule (specs/automation-triggers.md); schedule edits are ignored.
    const eventUpdate = buildEventTriggerUpdate(existing, params);
    if (eventUpdate) return this.repo.update(automationId, eventUpdate.params, eventUpdate.options, workspaceKey);
    // Switching to a recurrence rule or to "Run now only" (ledger rows 1905 and 1781), or leaving them.
    const modeSwitch = await planScheduleModeChange(existing, params);
    if (modeSwitch.kind === "into") {
      return this.repo.update(automationId, modeSwitch.params, modeSwitch.options, workspaceKey);
    }
    if (modeSwitch.kind === "out") {
      // Phase one drops the flags; the ordinary schedule edit below then supplies the next run.
      await this.repo.update(automationId, { rrule: null, manualOnly: false }, {}, workspaceKey);
      const refreshed = await this.repo.get(automationId, workspaceKey);
      if (!refreshed) return null;
      return this.updateScheduled(refreshed, modeSwitch.params, workspaceKey);
    }
    return this.updateScheduled(existing, modeSwitch.params, workspaceKey);
  }

  private async updateScheduled(
    existing: OrvletAutomation,
    params: OrvletAutomationUpdateParams,
    workspaceKey: string | undefined,
  ): Promise<OrvletAutomation | null> {
    const automationId = existing.automationId;
    if (params.scheduleRule) assertValidAutomationScheduleRule(params.scheduleRule);

    // Session Custom Repeat carrier The exam: intervalUnit+interval It must be limited and limited to 1–200, and with direct communication scheduleRule and the opposite.
    const { intervalUnit, interval, scheduleRule: directScheduleRule, ...restParams } = params;
    // `undefined` Not to be modified,`null` The clear cleansing means that there are already rules; the two cannot be mixed after the breakdown.
    // using `??` The combination will take `scheduleRule: null` As uncommunicated, the user can’t return to normal cron The Modification.
    const hasDirectScheduleRule = directScheduleRule !== undefined;
    assertValidAutomationIntervalCarrier({
      intervalUnit,
      interval,
      scheduleRule: hasDirectScheduleRule ? directScheduleRule : undefined,
      recurring: restParams.recurring,
      maxRuns: restParams.maxRuns,
    });
    const hasIntervalCarrier = intervalUnit !== undefined && interval !== undefined;

    // the maxRuns=null transformed undefined Then, on the one-time task 1 The calculation,
    // The limited task that has been run will be silently changed to completed. The empty top limit must be submitted with the unlimited cycle atom switch.
    if (!hasIntervalCarrier && restParams.maxRuns === null && restParams.recurring !== true) {
      throw new InvalidAutomationMaxRunsUpdateError();
    }

    const nextRecurring = hasIntervalCarrier ? true : (restParams.recurring ?? existing.recurring);
    if (nextRecurring && typeof restParams.maxRuns === "number") {
      throw new InvalidAutomationMaxRunsUpdateError("Remove the run limit to allow unlimited runs.");
    }

    // Limited tasks are only submitted recurring=true The time, the old maxRuns will be repo.update as preserved,
    // Creating an Unlimited Circle + The limited upper limit’s contradiction is hidden state. area level unified supplement null, Compatibility with old client and elimination of old caps atoms;
    // At the same time, it is hard to repair the same dirty data that has already existed in history.
    const normalizedParams: OrvletAutomationUpdateParams = hasIntervalCarrier
      ? forceIntervalCarrierRecurring(restParams)
      : nextRecurring &&
          restParams.maxRuns === undefined &&
          (restParams.recurring === true || existing.maxRuns !== undefined)
        ? { ...restParams, maxRuns: null }
        : restParams;

    const options: {
      nextRunAt?: number | null;
      lifecycleStatus?: OrvletAutomation["lifecycleStatus"];
      resetRetry?: boolean;
    } = {};

    // Changed cron_expr: validate + using now Repeated next_run_at + Cleaned retry The state.
    const cronChanged =
      normalizedParams.cronExpr !== undefined && normalizedParams.cronExpr !== existing.cronExpr;
    if (normalizedParams.cronExpr !== undefined && !isValidCronExpr(normalizedParams.cronExpr)) {
      throw new InvalidCronExprError(normalizedParams.cronExpr);
    }
    const updatedAt = Date.now();
    const effectiveCron = normalizedParams.cronExpr ?? existing.cronExpr;
    // Convert interval parameters into an authoritative scheduleRule.
    // Reset anchorAt to updatedAt so updated intervals take effect relative to the edit timestamp.
    const carrierScheduleRule = hasIntervalCarrier
      ? buildIntervalScheduleRule(intervalUnit, interval, effectiveCron, updatedAt)
      : undefined;
    const effectiveDirectScheduleRule = hasDirectScheduleRule
      ? directScheduleRule
      : carrierScheduleRule;
    const normalizedWithSchedule: OrvletAutomationUpdateParams =
      effectiveDirectScheduleRule !== undefined
        ? { ...normalizedParams, scheduleRule: effectiveDirectScheduleRule }
        : normalizedParams;
    if (effectiveDirectScheduleRule) {
      assertValidAutomationScheduleRule(effectiveDirectScheduleRule);
    }
    const explicitScheduleRule = effectiveDirectScheduleRule
      ? {
          ...effectiveDirectScheduleRule,
          // The content of the rule is unchanged only when other fields are saved, the original point is retained; the actual frequency change is only when this time is saved.
          anchorAt:
            existing.scheduleRule &&
            scheduleRuleDefinition(existing.scheduleRule) ===
              scheduleRuleDefinition(effectiveDirectScheduleRule)
              ? existing.scheduleRule.anchorAt
              : updatedAt,
        }
      : effectiveDirectScheduleRule;
    // cron Changed but the caller is not clear scheduleRule The old rules cannot continue to cover the new cron; Minutes to this time
    // Time change is restored, other cron Remove the old rules and restore the calendar cron the word.
    const inferredScheduleRule =
      cronChanged && effectiveDirectScheduleRule === undefined
        ? inferMinuteIntervalScheduleRule(effectiveCron, updatedAt)
        : undefined;
    const effectiveScheduleRule =
      effectiveDirectScheduleRule === undefined
        ? cronChanged
          ? inferredScheduleRule
          : existing.scheduleRule
        : (explicitScheduleRule ?? undefined);
    const updateParams =
      cronChanged && effectiveDirectScheduleRule === undefined
        ? { ...normalizedWithSchedule, scheduleRule: inferredScheduleRule ?? null }
        : effectiveDirectScheduleRule === undefined
          ? normalizedWithSchedule
          : { ...normalizedWithSchedule, scheduleRule: explicitScheduleRule ?? null };
    if (
      cronChanged ||
      normalizedParams.endAt !== undefined ||
      effectiveDirectScheduleRule !== undefined
    ) {
      options.nextRunAt = computeAutomationNextRunAt(
        {
          cronExpr: effectiveCron,
          scheduleRule: effectiveScheduleRule,
        },
        updatedAt,
      );
      options.resetRetry = true;
    }

    const effectiveEndAt =
      normalizedParams.endAt === undefined ? existing.endAt : (normalizedParams.endAt ?? undefined);
    if (
      effectiveEndAt !== undefined &&
      (options.nextRunAt ?? existing.nextRunAt ?? Infinity) > effectiveEndAt
    ) {
      options.nextRunAt = null;
      options.lifecycleStatus = "completed";
    } else if (
      normalizedParams.endAt !== undefined &&
      (existing.lifecycleStatus === "completed" || existing.lifecycleStatus === "failed")
    ) {
      options.lifecycleStatus = "active";
    }

    // Changed recurring / max_runs: Calculate the life cycle.
    if (normalizedParams.recurring !== undefined || normalizedParams.maxRuns !== undefined) {
      const nextMaxRuns =
        normalizedParams.maxRuns === undefined
          ? existing.maxRuns
          : (normalizedParams.maxRuns ?? undefined);
      // runCount is Card The number of exhibitions, including manual run; If you have a limited plan,
      // Users can edit it manually maxRuns Change the task in advance completed.
      const scheduledRunCount = await this.repo.getScheduledRunCount(automationId, workspaceKey);
      if (scheduledRunCount === null) return null;
      // and markDispatched Speech consistency: Unlimited assignments unlikely max_runs Time for one-time tasks(The upper limit 1)to deal.
      const reachedMax = !nextRecurring && scheduledRunCount >= (nextMaxRuns ?? 1);
      if (reachedMax) {
        options.lifecycleStatus = "completed";
      } else if (
        existing.lifecycleStatus === "completed" ||
        existing.lifecycleStatus === "failed"
      ) {
        // It was final, and after the editing it was running again → Resurrection to active and recount next_run_at.
        options.lifecycleStatus = "active";
        if (options.nextRunAt === undefined) {
          options.nextRunAt = computeAutomationNextRunAt(
            {
              cronExpr: effectiveCron,
              scheduleRule: effectiveScheduleRule,
            },
            updatedAt,
          );
        }
      }
    }

    return this.repo.update(automationId, updateParams, options, workspaceKey);
  }

  async delete(automationId: string, scope?: AutomationWorkspaceScope): Promise<boolean> {
    const deleted = await this.repo.delete(automationId, resolveScopeKey(scope));
    if (deleted) await removeAutomationSkillFile(this.skillRoot, automationId);
    return deleted;
  }

  /** Deletes the scheduled tasks that post into the given tasks; returns how many were removed. */
  async deleteBoundToTasks(scope: { workspacePath: string; workspaceIdentity?: string }, taskIds: readonly string[]): Promise<number> {
    let removed = 0;
    for (const id of await this.repo.listIdsBoundToTasks(scope, taskIds)) if (await this.delete(id, scope)) removed += 1;
    return removed;
  }

  /** suspended / to recover. */
  async setEnabled(
    automationId: string,
    enabled: boolean,
    scope?: AutomationWorkspaceScope,
  ): Promise<void> {
    return this.repo.setEnabled(automationId, enabled, resolveScopeKey(scope));
  }

  /** Failed task manual run: back active, The number, according to cron Calculate the next time. */
  async restart(automationId: string, scope?: AutomationWorkspaceScope): Promise<void> {
    const workspaceKey = resolveScopeKey(scope);
    const existing = await this.repo.get(automationId, workspaceKey);
    if (!existing) return;
    // completed is the terminal state after a finite schedule is exhausted; an older UI/RPC restart and resurrection;
    // only failed The representative can restore the abnormality, allowing the user to manually reverse the next run.
    if (existing.lifecycleStatus !== "failed") return;
    const nextRunAt = existing.eventTrigger ? null : computeAutomationNextRunAt(existing);
    return this.repo.restart(automationId, { nextRunAt }, workspaceKey);
  }

  /** Instantly running: Create for current host Directly sent manual run, Not modified cron The plan. */
  async runNow(
    automationId: string,
    scope?: AutomationWorkspaceScope,
  ): Promise<{ automation: OrvletAutomation; run: OrvletAutomationRun } | null> {
    const workspaceKey = resolveScopeKey(scope);
    const existing = await this.repo.get(automationId, workspaceKey);
    if (!existing) return null;
    return this.repo.runNow(automationId, { now: Date.now() }, workspaceKey);
  }

  async listRuns(
    automationId: string,
    scope?: AutomationWorkspaceScope,
  ): Promise<OrvletAutomationRun[]> {
    return this.repo.listRuns(automationId, resolveScopeKey(scope));
  }
  async deleteRun(runId: string, scope?: AutomationWorkspaceScope): Promise<void> {
    return this.repo.deleteRun(runId, resolveScopeKey(scope));
  }

  /** Mark Read for every finished run in the history (ledger row 1911); returns how many changed. */
  async markRunsRead(automationId: string, scope?: AutomationWorkspaceScope): Promise<number> {
    return this.repo.markRunsRead(automationId, resolveScopeKey(scope));
  }

  /** Archives every finished run of the task in one action (ledger row 1911); returns how many changed. */
  async archiveEligibleRuns(automationId: string, scope?: AutomationWorkspaceScope): Promise<number> {
    return this.repo.archiveEligibleRuns(automationId, resolveScopeKey(scope));
  }

  /** Brings archived runs back into the history. */
  async unarchiveRuns(automationId: string, scope?: AutomationWorkspaceScope): Promise<number> {
    return this.repo.unarchiveRuns(automationId, resolveScopeKey(scope));
  }

  /** Cancel request for a running runner run of this workspace; the following Host stops it (specs/runner-scheduled-automations-row1361.md). */
  async cancelRun(runId: string, scope?: AutomationWorkspaceScope): Promise<boolean> { return this.repo.requestRunnerCancel(runId, resolveScopeKey(scope)); }
}
