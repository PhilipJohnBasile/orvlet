// Idle-time tasks (specs/idle-time-tasks.md): the create parameters of a one-shot automation that is
// due at once. The Local Host's admission check decides when it really starts; its stored cron is only
// the compatible one-shot display form. The repository refuses what an idle-time task cannot combine with.
import type { OrvletAutomationCreateParams } from "@orvlet/shared";
import { buildRelativeDelaySchedule } from "#src/session/automationCron.js";

export function buildIdleTaskCreate(
  params: OrvletAutomationCreateParams,
  createdAt = Date.now(),
): [OrvletAutomationCreateParams, { nextRunAt: number }] {
  if (params.relativeDelayMinutes !== undefined || params.intervalUnit !== undefined || params.scheduleRule) {
    throw new Error("An idle-time task has no schedule.");
  }
  if (params.recurring || (params.maxRuns ?? 1) !== 1) throw new Error("An idle-time task runs only once.");
  const {
    relativeDelayMinutes: _relativeDelayMinutes,
    intervalUnit: _intervalUnit,
    interval: _interval,
    ...persistedParams
  } = params;
  return [{ ...persistedParams, ...buildRelativeDelaySchedule(1, createdAt), recurring: false }, { nextRunAt: createdAt }];
}
