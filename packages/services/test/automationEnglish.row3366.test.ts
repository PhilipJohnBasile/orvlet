import assert from "node:assert/strict";
import test from "node:test";
import type { OrvletAutomationScheduleRule } from "@orvlet/shared";
import {
  assertValidAutomationScheduleRule,
  InvalidAutomationScheduleRuleError,
  InvalidAutomationMaxRunsUpdateError,
  InvalidCronExprError,
} from "../src/session/automationScheduleRules.js";
import {
  assertValidAutomationIntervalCarrier,
  InvalidAutomationIntervalCarrierError,
} from "../src/session/automationIntervalCarrier.js";

test("custom repeat errors name the rejected choice and preserve the error class", () => {
  const rule: OrvletAutomationScheduleRule = {
    unit: "monthly",
    interval: 1200,
    hour: 23,
    minute: 59,
    monthDays: [1, 31],
    anchorAt: 0,
  };
  assert.doesNotThrow(() => assertValidAutomationScheduleRule(rule));
  const cases: Array<[Partial<OrvletAutomationScheduleRule>, string]> = [
    [{ interval: 1201 }, "The monthly interval cannot exceed 1,200 months."],
    [{ hour: 24 }, "Enter a whole number from 0 to 23 for the hour."],
    [{ minute: -1 }, "Enter a whole number from 0 to 59 for the minute."],
    [{ weekdays: [] }, "Choose at least one weekday. Weekday numbers range from 0 to 6."],
    [{ monthDays: [32] }, "Choose at least one day of the month from 1 to 31."],
  ];
  for (const [fields, expected] of cases) {
    assert.throws(
      () => assertValidAutomationScheduleRule({ ...rule, ...fields }),
      (error: unknown) =>
        error instanceof InvalidAutomationScheduleRuleError &&
        error.message === "Invalid schedule. " + expected,
    );
  }
});

test("interval limits, conflicting choices and cron still have distinct errors", () => {
  const repeat = { intervalUnit: "daily" as const, interval: 200 };
  assert.doesNotThrow(() => assertValidAutomationIntervalCarrier(repeat));
  assert.throws(
    () => assertValidAutomationIntervalCarrier({ ...repeat, interval: 201 }),
    (error: unknown) =>
      error instanceof InvalidAutomationIntervalCarrierError &&
      /whole number from 1 to 200/.test(error.message),
  );
  assert.throws(
    () => assertValidAutomationIntervalCarrier({ ...repeat, relativeDelayMinutes: 5 }),
    (error: unknown) =>
      error instanceof InvalidAutomationIntervalCarrierError &&
      /one-time delay/.test(error.message),
  );
  assert.equal(new InvalidCronExprError("bad rule").message, 'Invalid cron expression "bad rule".');
  assert.match(new InvalidAutomationMaxRunsUpdateError().message, /run limit/);
});
