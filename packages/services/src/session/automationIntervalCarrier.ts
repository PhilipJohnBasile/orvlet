import type {
  OrvletAutomationIntervalUnit,
  OrvletAutomationScheduleRule,
  OrvletAutomationUpdateParams,
} from "@orvlet/shared";

/** Session custom repeat carrier controlled upper limit; do not touch the scheduleRule area limit in page history management. */
const MAX_SESSION_AUTOMATION_INTERVAL = 200;

/** Session custom repeat carrier comparison, range, or mutual exclusion checks. */
export class InvalidAutomationIntervalCarrierError extends Error {
  constructor(message: string) {
    super(`Invalid repeat interval. ${message}`);
    this.name = "InvalidAutomationIntervalCarrierError";
  }
}

/**
 * Verify Session Cron The tools and UI shared interval carrier.
 *
 * intervalUnit + interval It’s controlled input. The service level must be checked again to avoid the old client or internal call bypass
 * contract/protocol After writing beyond UI Interval of language.`scheduleRule: null` is update The clear cleansing
 * semantics, and must not be combined with carrier Mixed, otherwise it is not possible to determine whether the new rules are built or the rules are deleted.
 */
export function assertValidAutomationIntervalCarrier(input: {
  intervalUnit?: OrvletAutomationIntervalUnit;
  interval?: number;
  scheduleRule?: OrvletAutomationScheduleRule | null;
  relativeDelayMinutes?: number;
  recurring?: boolean;
  maxRuns?: number | null;
}): void {
  const { intervalUnit, interval, scheduleRule, relativeDelayMinutes, recurring, maxRuns } = input;
  if ((intervalUnit === undefined) !== (interval === undefined)) {
    throw new InvalidAutomationIntervalCarrierError(
      "Specify both the repeat interval and its unit.",
    );
  }
  if (
    interval !== undefined &&
    (!Number.isInteger(interval) || interval < 1 || interval > MAX_SESSION_AUTOMATION_INTERVAL)
  ) {
    throw new InvalidAutomationIntervalCarrierError(`Enter a whole number from 1 to ${MAX_SESSION_AUTOMATION_INTERVAL}.`);
  }
  if (intervalUnit !== undefined && relativeDelayMinutes !== undefined) {
    throw new InvalidAutomationIntervalCarrierError(
      "Choose either a repeat interval or a one-time delay.",
    );
  }
  if (intervalUnit !== undefined && scheduleRule !== undefined) {
    throw new InvalidAutomationIntervalCarrierError(
      "Choose either a repeat interval or a custom schedule.",
    );
  }
  // carrier The true meaning of the word is an infinite cycle; if released recurring=false or maxRuns, repository will
  // Once upon the first delivery / The limited task ends, leave scheduleRule Data that contradicts the life cycle pattern.
  if (intervalUnit !== undefined && recurring === false) {
    throw new InvalidAutomationIntervalCarrierError("Enable recurring runs to use a repeat interval.");
  }
  if (intervalUnit !== undefined && typeof maxRuns === "number") {
    throw new InvalidAutomationIntervalCarrierError(
      "Remove the run limit to use a repeat interval.",
    );
  }
}

/** carrier Updates must switch atoms to unlimited cycles, avoid scheduleRule Distinguish with life cycle patterns. */
export function forceIntervalCarrierRecurring(
  params: OrvletAutomationUpdateParams,
): OrvletAutomationUpdateParams {
  return { ...params, recurring: true, maxRuns: null };
}
