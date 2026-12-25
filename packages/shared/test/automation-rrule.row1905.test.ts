// Run with: pnpm exec tsx --test packages/shared/test/automation-rrule.row1905.test.ts
// RFC 5545 recurrence rules for scheduled tasks (ledger row 1905; specs/scheduled-tasks.md,
// "Recurrence rules"): parsing, refusals by name, and the next run times of the rule, including
// the RFC 5545 section 3.8.5.3 examples that fit the supported parts.
import assert from "node:assert/strict";
import test from "node:test";
import { formatRRuleLocalTime, nextRRuleOccurrences, nextRRuleRunAt, parseAutomationRRule, previewRRuleRuns } from "../src/automation-rrule.js";

const local = (y: number, mo: number, d: number, h = 0, mi = 0, s = 0) => new Date(y, mo - 1, d, h, mi, s).getTime();

function runs(text: string, dtstart: number, after: number, limit: number): string[] {
  const parsed = parseAutomationRRule(text, dtstart);
  assert.ok(parsed.ok, parsed.ok ? "" : parsed.error);
  return nextRRuleOccurrences(parsed.rule, after, limit).map(formatRRuleLocalTime);
}

test("a daily rule from DTSTART lists the following mornings", () => {
  assert.deepEqual(runs("DTSTART:20261024T090000\nRRULE:FREQ=DAILY", 0, local(2026, 10, 24, 9, 0, 0), 3), [
    "20261025T090000",
    "20261026T090000",
    "20261027T090000",
  ]);
});

test("FREQ=DAILY;COUNT=10 stops after ten (RFC 5545 example)", () => {
  const all = runs("DTSTART:19970902T090000\nRRULE:FREQ=DAILY;COUNT=10", 0, local(1997, 9, 1), 50);
  assert.equal(all.length, 10);
  assert.equal(all[0], "19970902T090000");
  assert.equal(all[9], "19970911T090000");
});

test("every other day, every 10 days, UNTIL (RFC 5545 examples)", () => {
  assert.deepEqual(runs("DTSTART:19970902T090000\nRRULE:FREQ=DAILY;INTERVAL=2;COUNT=3", 0, 0, 10), ["19970902T090000", "19970904T090000", "19970906T090000"]);
  assert.deepEqual(runs("DTSTART:19970902T090000\nRRULE:FREQ=DAILY;INTERVAL=10;COUNT=3", 0, 0, 10), ["19970902T090000", "19970912T090000", "19970922T090000"]);
  assert.deepEqual(runs("DTSTART:19971224T090000\nRRULE:FREQ=DAILY;UNTIL=19971227", 0, 0, 10), ["19971224T090000", "19971225T090000", "19971226T090000", "19971227T090000"]);
});

test("weekly on Tuesday and Thursday, every other week (RFC 5545 example)", () => {
  assert.deepEqual(runs("DTSTART:19970902T090000\nRRULE:FREQ=WEEKLY;INTERVAL=2;COUNT=6;WKST=SU;BYDAY=TU,TH", 0, 0, 10), [
    "19970902T090000",
    "19970904T090000",
    "19970916T090000",
    "19970918T090000",
    "19970930T090000",
    "19971002T090000",
  ]);
});

test("weekdays at 9:30 with BYHOUR and BYMINUTE", () => {
  assert.deepEqual(runs("RRULE:FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR;BYHOUR=9;BYMINUTE=30", local(2026, 10, 23, 8, 0, 0), local(2026, 10, 23, 12, 0, 0), 4), [
    "20261026T093000",
    "20261027T093000",
    "20261028T093000",
    "20261029T093000",
  ]);
});

test("monthly on the first Friday and on the last day (RFC 5545 examples)", () => {
  assert.deepEqual(runs("DTSTART:19970905T090000\nRRULE:FREQ=MONTHLY;COUNT=4;BYDAY=1FR", 0, 0, 10), ["19970905T090000", "19971003T090000", "19971107T090000", "19971205T090000"]);
  assert.deepEqual(runs("DTSTART:19970930T090000\nRRULE:FREQ=MONTHLY;COUNT=4;BYMONTHDAY=-1", 0, 0, 10), ["19970930T090000", "19971031T090000", "19971130T090000", "19971231T090000"]);
  assert.deepEqual(runs("DTSTART:19970904T090000\nRRULE:FREQ=MONTHLY;COUNT=3;BYDAY=TU,WE,TH;BYSETPOS=3", 0, 0, 10), ["19970904T090000", "19971007T090000", "19971106T090000"]);
});

test("monthly on the 31st skips months without one (RFC 5545 example)", () => {
  assert.deepEqual(runs("DTSTART:20260131T090000\nRRULE:FREQ=MONTHLY;COUNT=5", 0, 0, 10), ["20260131T090000", "20260331T090000", "20260531T090000", "20260731T090000", "20260831T090000"]);
});

test("yearly on a date and on the last Monday of May", () => {
  assert.deepEqual(runs("DTSTART:20260704T120000\nRRULE:FREQ=YEARLY;COUNT=3", 0, 0, 10), ["20260704T120000", "20270704T120000", "20280704T120000"]);
  assert.deepEqual(runs("DTSTART:20260525T090000\nRRULE:FREQ=YEARLY;COUNT=3;BYMONTH=5;BYDAY=-1MO", 0, 0, 10), ["20260525T090000", "20270531T090000", "20280529T090000"]);
});

test("hourly and minutely rules keep their minute and honor BYHOUR", () => {
  assert.deepEqual(runs("DTSTART:20261024T090500\nRRULE:FREQ=HOURLY;INTERVAL=6", 0, local(2026, 10, 24, 9, 5, 0), 3), ["20261024T150500", "20261024T210500", "20261025T030500"]);
  assert.deepEqual(runs("DTSTART:20261024T000000\nRRULE:FREQ=MINUTELY;INTERVAL=15;BYHOUR=9,10", 0, local(2026, 10, 24, 0, 0, 0), 5), [
    "20261024T090000",
    "20261024T091500",
    "20261024T093000",
    "20261024T094500",
    "20261024T100000",
  ]);
});

test("a far-future 'after' is reached without walking every period", () => {
  const rule = parseAutomationRRule("DTSTART:20200101T090000\nRRULE:FREQ=MINUTELY;INTERVAL=5", 0);
  assert.ok(rule.ok);
  const next = nextRRuleOccurrences(rule.rule, local(2026, 10, 24, 12, 2, 0), 2).map(formatRRuleLocalTime);
  assert.deepEqual(next, ["20261024T120500", "20261024T121000"]);
});

test("the stored text round-trips and drives the same next run (nextRRuleRunAt / previewRRuleRuns)", () => {
  const parsed = parseAutomationRRule("FREQ=WEEKLY;BYDAY=MO;BYHOUR=7;BYMINUTE=0", local(2026, 10, 24, 11, 0, 0));
  assert.ok(parsed.ok);
  assert.match(parsed.normalized, /^DTSTART:20261024T110100\nRRULE:FREQ=WEEKLY;BYDAY=MO;BYHOUR=7;BYMINUTE=0$/u);
  const after = local(2026, 10, 24, 12, 0, 0);
  assert.equal(formatRRuleLocalTime(nextRRuleRunAt(parsed.normalized, after)!), "20261026T070000");
  assert.deepEqual(previewRRuleRuns(parsed.normalized, after, 3).map(formatRRuleLocalTime), ["20261026T070000", "20261102T070000", "20261109T070000"]);
  assert.equal(nextRRuleRunAt("garbage", after), null);
});

test("without a DTSTART line the rule starts at the next whole minute, so COUNT counts runs that will happen", () => {
  const saved = local(2026, 10, 24, 11, 0, 30);
  const parsed = parseAutomationRRule("FREQ=MINUTELY;COUNT=2", saved);
  assert.ok(parsed.ok);
  assert.equal(formatRRuleLocalTime(parsed.rule.dtstart), "20261024T110100");
  assert.deepEqual(nextRRuleOccurrences(parsed.rule, saved, 5).map(formatRRuleLocalTime), ["20261024T110100", "20261024T110200"], "two runs, both after the moment of saving");
  // Saved exactly on a minute boundary, the moment of saving itself is not a run.
  const onBoundary = parseAutomationRRule("FREQ=MINUTELY;COUNT=2", local(2026, 10, 24, 11, 0, 0));
  assert.ok(onBoundary.ok);
  assert.equal(formatRRuleLocalTime(onBoundary.rule.dtstart), "20261024T110100");
});

test("a finished COUNT or UNTIL rule has no next run", () => {
  assert.equal(nextRRuleRunAt("DTSTART:20260101T090000\nRRULE:FREQ=DAILY;COUNT=2", local(2026, 6, 1)), null);
  assert.equal(nextRRuleRunAt("DTSTART:20260101T090000\nRRULE:FREQ=DAILY;UNTIL=20260102", local(2026, 6, 1)), null);
});

test("unsupported and invalid rules are refused by name", () => {
  const refusal = (text: string) => {
    const parsed = parseAutomationRRule(text, 0);
    assert.equal(parsed.ok, false, text);
    return parsed.ok ? "" : parsed.error;
  };
  assert.match(refusal(""), /Enter a recurrence rule/u);
  assert.match(refusal("FREQ=SECONDLY"), /SECONDLY is not supported/u);
  assert.match(refusal("FREQ=DAILY;BYWEEKNO=20"), /BYWEEKNO is not supported/u);
  assert.match(refusal("FREQ=YEARLY;BYYEARDAY=100"), /BYYEARDAY is not supported/u);
  assert.match(refusal("DTSTART;TZID=America/New_York:20261101T090000\nRRULE:FREQ=DAILY"), /TZID is not supported/u);
  assert.match(refusal("DTSTART:20261101T090000Z\nRRULE:FREQ=DAILY"), /UTC/u);
  assert.match(refusal("INTERVAL=2"), /FREQ/u);
  assert.match(refusal("FREQ=DAILY;INTERVAL=0"), /INTERVAL/u);
  assert.match(refusal("FREQ=DAILY;COUNT=2;UNTIL=20270101"), /COUNT and UNTIL/u);
  assert.match(refusal("FREQ=WEEKLY;BYDAY=2TU"), /MONTHLY or FREQ=YEARLY/u);
  assert.match(refusal("FREQ=DAILY;BYHOUR=24"), /out of range/u);
  assert.match(refusal("FREQ=MONTHLY;BYMONTHDAY=0"), /out of range/u);
  assert.match(refusal("FREQ=WEEKLY;BYMONTHDAY=1"), /BYMONTHDAY cannot/u);
  assert.match(refusal("FREQ=DAILY;BYSETPOS=1"), /BYSETPOS needs/u);
  assert.match(refusal("FREQ=DAILY;FOO=1"), /not a recognized/u);
  assert.match(refusal("FREQ=DAILY\nFREQ=WEEKLY"), /Only one RRULE/u);
});
