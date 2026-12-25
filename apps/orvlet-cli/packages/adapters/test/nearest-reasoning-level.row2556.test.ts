// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/nearest-reasoning-level.row2556.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { nearestReasoningLevel } from "../src/model/nearest-reasoning-level.ts";
import { buildRequestControlsReport } from "../src/model/request-controls-report.ts";
import { requestSettingsLines } from "../../../../../packages/ui/src/session-diagnostics/RequestSettings.tsx";

test("exact match is kept", () => {
  assert.equal(nearestReasoningLevel("high", ["low", "high"]), "high");
});
test("nearest by rank, tie goes lower", () => {
  assert.equal(nearestReasoningLevel("medium", ["low", "high"]), "low");
  assert.equal(nearestReasoningLevel("xhigh", ["low", "medium", "high"]), "high");
  assert.equal(nearestReasoningLevel("minimal", ["medium", "high"]), "medium");
  assert.equal(nearestReasoningLevel("high", ["none", "low"]), "low");
});
test("unrankable levels are not guessed", () => {
  assert.equal(nearestReasoningLevel("turbo", ["low", "high"]), undefined);
  assert.equal(nearestReasoningLevel("high", ["a", "b"]), undefined);
});
test("report and inspector name the requested and used level", () => {
  const report = buildRequestControlsReport({
    reasoningLevel: "low",
    requestedReasoningLevel: "medium",
    mapping: { fields: [], ignored: [] } as never,
    outcomes: [],
  });
  assert.equal(report.reasoningLevelRequested, "medium");
  const [line] = requestSettingsLines(report);
  assert.match(line!.text, /Reasoning level low \(nearest supported to medium/);
});

test("the inspector names the tool-calling mode of the request (row 2522)", () => {
  const report = buildRequestControlsReport({ toolCallingMode: "text", mapping: { fields: [], ignored: [] } as never, outcomes: [] });
  assert.equal(report.toolCalling, "text");
  const line = requestSettingsLines(report).find((entry) => entry.kind === "tool-calling");
  assert.match(line!.text, /^Tool calls: text/);
  assert.equal(requestSettingsLines(buildRequestControlsReport({ mapping: { fields: [], ignored: [] } as never, outcomes: [] })).some((entry) => entry.kind === "tool-calling"), false);
});
