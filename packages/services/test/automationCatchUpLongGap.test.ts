// A frequent schedule missed for a long time (a Mac asleep for weeks) must still report the most
// recent missed occurrence, not the one where a fixed iteration limit happened to stop.
import assert from "node:assert/strict";
import test from "node:test";
import { latestMissedOccurrence } from "../src/session/automationCatchUp.js";

const MINUTE = 60_000;

test("latest missed occurrence of an every-minute schedule missed for two weeks", () => {
  const missedAt = new Date(2026, 8, 1, 9, 0).getTime();
  const now = new Date(2026, 8, 15, 9, 0, 30).getTime();
  const started = performance.now();
  const latest = latestMissedOccurrence({ cronExpr: "* * * * *" }, missedAt, now);
  const elapsed = performance.now() - started;
  assert.equal(latest, new Date(2026, 8, 15, 9, 0).getTime());
  assert.ok(elapsed < 250, `took ${elapsed.toFixed(0)}ms`);
});

test("latest missed occurrence of an hourly schedule missed for a year", () => {
  const missedAt = new Date(2025, 8, 1, 9, 0).getTime();
  const now = new Date(2026, 8, 1, 9, 30).getTime();
  assert.equal(
    latestMissedOccurrence({ cronExpr: "0 * * * *" }, missedAt, now),
    new Date(2026, 8, 1, 9, 0).getTime(),
  );
});

test("no later occurrence falls back to the missed time", () => {
  const missedAt = new Date(2026, 8, 1, 9, 0).getTime();
  assert.equal(latestMissedOccurrence({ cronExpr: "0 9 * * *" }, missedAt, missedAt + 30 * MINUTE), missedAt);
});
