// Run with: pnpm exec tsx --test tests/orvlet-engine-usage.test.ts
// specs/orvlet-engine.md, "Engine page", Usage: requests per local hour over the last 7 days from the
// engine log files (engine.log and its rotations), counted by Main and added to the monitor answer
// also while the engine is stopped; files re-read only when they change; the card's grid, shades and
// screen-reader summary.
import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { engineRequestTimes, engineUsageByHour, engineUsageLevel } from "../packages/shared/src/orvlet-engine-usage.ts";
import { hostOrvletEngineResultSchema } from "../packages/shared/src/orvlet-engine.ts";
import { createOrvletEngineUsageReader } from "../packages/desktop/src/main/orvletEngineUsage.ts";
import { answerOrvletEngineRequest } from "../packages/desktop/src/main/orvletEngineRequests.ts";
import type { OrvletEngineSupervisor } from "../packages/desktop/src/main/orvletEngine.ts";
import { EngineUsageCard, engineUsageSummary } from "../packages/ui/src/settings/model-library/EngineUsageCard.tsx";

// Local times, so the test holds in every time zone.
const now = new Date(2026, 8, 29, 15, 30);
const at = (daysAgo: number, hour: number, minute = 5) => new Date(2026, 8, 29 - daysAgo, hour, minute);

function line(event: string, time: Date, fields: Record<string, unknown> = {}): string {
  return `${JSON.stringify({ time: time.toISOString(), level: "info", event, fields })}\n`;
}

test("request times come from request entries only; torn and foreign lines are skipped", () => {
  const text = [
    line("request", at(0, 9)),
    line("model.loaded", at(0, 9)),
    '{"time":"2026-09-29T10:00:00Z","level":"info","event":"requ\n',
    'not json with "request"\n',
    line("request", at(1, 23)),
  ].join("");
  assert.deepEqual(engineRequestTimes(text), [at(0, 9).getTime(), at(1, 23).getTime()]);
});

test("usage counts requests per local hour over the last 7 days, today last", () => {
  const usage = engineUsageByHour(
    [at(0, 9), at(0, 9, 40), at(0, 14), at(6, 0), at(7, 12), at(0, 16) /* after now */].map((date) => date.getTime()),
    now,
  );
  assert.equal(usage.days.length, 7);
  assert.equal(usage.days[6]!.date, "2026-09-29");
  assert.equal(usage.days[0]!.date, "2026-09-23");
  assert.equal(usage.days[6]!.hours[9], 2);
  assert.equal(usage.days[6]!.hours[14], 1);
  assert.equal(usage.days[0]!.hours[0], 1);
  assert.equal(usage.total, 4, "8 days ago and the future are not counted");
  assert.equal(usage.oldest, at(7, 12).getTime());
  assert.equal(engineUsageLevel(0, 10), 0);
  assert.equal(engineUsageLevel(1, 10), 1);
  assert.equal(engineUsageLevel(5, 10), 2);
  assert.equal(engineUsageLevel(10, 10), 4);
});

test("Main reads the log and its rotations, re-reads a file only when it changed, and answers monitor with usage while stopped", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-engine-usage-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const logs = join(dir, "engine", "logs");
  await mkdir(logs, { recursive: true });
  const logPath = join(logs, "engine.log");
  await writeFile(`${logPath}.2`, line("request", at(5, 8)));
  await writeFile(`${logPath}.1`, line("request", at(3, 11)) + line("engine.started", at(3, 11)));
  await writeFile(logPath, line("request", at(0, 10)));
  const reader = createOrvletEngineUsageReader(logPath);
  const first = await reader.read(now);
  assert.equal(first.total, 3);
  assert.equal(first.days[1]!.hours[8], 1);
  assert.equal(first.days[3]!.hours[11], 1);
  await appendFile(logPath, line("request", at(0, 10, 30)));
  const second = await reader.read(now);
  assert.equal(second.total, 4, "an appended request is counted");
  assert.equal(second.days[6]!.hours[10], 2);

  const stopped = {
    state: () => ({ process: "stopped", generation: 1 }),
    monitor: async () => ({ state: { process: "stopped", generation: 1 } }),
  } as unknown as OrvletEngineSupervisor;
  const answer = await answerOrvletEngineRequest(stopped, { type: "orvlet-engine-request", requestId: crypto.randomUUID(), operation: "monitor" }, undefined, {
    read: () => reader.read(now),
  });
  assert.equal(answer.ok, true);
  assert.equal(answer.monitor, undefined, "no snapshot from a stopped engine");
  assert.equal(answer.usage?.total, 4, "usage is answered while the engine is stopped");
  // The Host validates the whole result, usage included.
  assert.ok(hostOrvletEngineResultSchema.safeParse({ type: "orvlet-engine-result", requestId: crypto.randomUUID(), ...answer }).success);
  const failing = await answerOrvletEngineRequest(stopped, { type: "orvlet-engine-request", requestId: crypto.randomUUID(), operation: "monitor" }, undefined, {
    read: async () => {
      throw new Error("unreadable");
    },
  });
  assert.equal(failing.ok, true, "an unreadable log leaves usage out; the monitor still answers");
  assert.equal(failing.usage, undefined);
});

test("the Usage card draws 7 × 24 cells with titles and a text summary", () => {
  const usage = engineUsageByHour([at(0, 9), at(0, 9, 40), at(2, 22)].map((date) => date.getTime()), now);
  const html = renderToStaticMarkup(createElement(EngineUsageCard, { usage }));
  assert.equal((html.match(/data-testid="engine-usage-day"/gu) ?? []).length, 7);
  assert.equal((html.match(/class="h-3 rounded-sm /gu) ?? []).length, 7 * 24);
  assert.match(html, /3 requests<\/span>|3 requests in the last 7 days/u);
  assert.match(html, /title="[^"]*09:00: 2 requests"/u);
  assert.match(html, /bg-primary\/90/u, "the busiest hour has the strongest shade");
  assert.match(engineUsageSummary(usage), /^3 requests in the last 7 days\. Busiest hour: .* 09:00 with 2\./u);
  assert.equal(engineUsageSummary(engineUsageByHour([], now)), "No requests in the last 7 days.");
});
