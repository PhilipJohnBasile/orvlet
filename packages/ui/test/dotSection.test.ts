// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/dotSection.test.ts
// specs/dots.md: Settings → Dot presentation (status line, goals parsing, intervals, run labels)
// and the composer's dot profile item, which appears only while the dot is set up and on.
import assert from "node:assert/strict";
import test from "node:test";
import type { DotSettings, DotView } from "@orvlet/shared";
import {
  aboutRemaining,
  charactersLeft,
  describeDotStatus,
  describeRunStatus,
  intervalChoices,
  isRunInProgress,
  parseGoalsText,
} from "../src/settings/dot/dotSectionModel.ts";
import { dotAgentProfileItem } from "../src/v4/composer/agentProfileMenuItems.ts";

const settings: DotSettings = {
  version: 1,
  enabled: true,
  name: "Juniper",
  about: "",
  goals: [],
  preferences: [],
  paused: false,
  research: { enabled: true, intervalHours: 24, allowWeb: false, automationId: "a1" },
  createdAt: 1,
  updatedAt: 1,
};
const view = (overrides: Partial<DotView> = {}, dot: Partial<DotSettings> = {}): DotView => ({
  filePath: "/h/.orvlet/cli/dot.json",
  settings: { ...settings, ...dot },
  research: { automationId: "a1", scheduled: true },
  researchWorkspacePath: "/h/.orvlet/workspace/default",
  ...overrides,
});

test("the status line follows setup, on/off, pause, research and a deleted automation", () => {
  assert.equal(describeDotStatus(null).kind, "not-set-up");
  assert.equal(describeDotStatus(view({ settings: null })).kind, "not-set-up");
  assert.equal(describeDotStatus(view({}, { enabled: false })).kind, "off");
  assert.equal(describeDotStatus(view({}, { paused: true })).kind, "paused");
  assert.equal(describeDotStatus(view({}, { research: { enabled: false, intervalHours: 24, allowWeb: false } })).kind, "research-off");
  assert.match(describeDotStatus(view({ research: { automationId: "a1", scheduled: false, missing: true } })).text, /deleted/);
  assert.equal(describeDotStatus(view()).kind, "researching");
});

test("goals are one per line and bounded", () => {
  assert.deepEqual(parseGoalsText(" Ship 2.0 \n\nTidy docs\n"), { goals: ["Ship 2.0", "Tidy docs"], remaining: 1983 });
  assert.match(parseGoalsText(Array.from({ length: 21 }, (_, i) => `g${i}`).join("\n")).error ?? "", /at most 20/);
  const over = parseGoalsText(Array.from({ length: 5 }, () => "g".repeat(450)).join("\n"));
  assert.equal(over.remaining, -250);
  assert.match(over.error ?? "", /250 characters over the limit of 2000/);
  assert.equal(charactersLeft(12), "12 characters left");
  assert.equal(charactersLeft(-3), "3 characters over the limit");
  assert.equal(aboutRemaining("  abc  "), 1997);
});

test("intervals keep an unusual stored value selectable", () => {
  assert.ok(intervalChoices(24).some((choice) => choice.label === "Once a day"));
  assert.ok(intervalChoices(5).some((choice) => choice.hours === 5 && choice.label === "Every 5 hours"));
});

test("run labels and the in-progress check used for Stop", () => {
  const base = { runId: "r", trigger: "schedule", createdAt: 1, updatedAt: 1 };
  assert.equal(describeRunStatus({ ...base, dispatchStatus: "skipped" }), "Missed");
  assert.equal(describeRunStatus({ ...base, dispatchStatus: "dispatched", outcome: "succeeded" }), "Finished");
  assert.equal(isRunInProgress({ ...base, dispatchStatus: "dispatched", outcome: "running" }), true);
  assert.equal(isRunInProgress({ ...base, dispatchStatus: "dispatched", outcome: "succeeded" }), false);
});

test("the composer offers the dot only while it is set up, readable and on", () => {
  assert.equal(dotAgentProfileItem(null), null);
  assert.equal(dotAgentProfileItem(view({ settings: null })), null);
  assert.equal(dotAgentProfileItem(view({}, { enabled: false })), null);
  assert.equal(dotAgentProfileItem(view({ error: "bad" })), null);
  const item = dotAgentProfileItem(view());
  assert.equal(item?.id, "dot");
  assert.equal(item?.name, "Juniper");
  assert.equal(item?.modelSelection, undefined);
  assert.equal(item?.defaultPermissionMode, undefined);
});
