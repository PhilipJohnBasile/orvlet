// Run with: pnpm exec tsx --test tests/dots-shared.test.ts
// specs/dots.md: the dot settings schema, parsing, serialization and prompt builders.
import assert from "node:assert/strict";
import test from "node:test";
import { mainAgentProfileIdSchema } from "../packages/shared/src/agent-profiles.ts";
import {
  buildDotInstructions,
  buildDotResearchPrompt,
  DOT_PREFERENCES_BUDGET,
  dotProfileUpdateSchema,
  dotResearchBlockReason,
  goalsLength,
  planDotInstructions,
  selectDotPreferences,
  dotResearchUpdateSchema,
  parseDotSettingsText,
  serializeDotSettings,
  type DotSettings,
} from "../packages/shared/src/dots.ts";

const base: DotSettings = {
  version: 1,
  enabled: false,
  name: "Juniper",
  about: "",
  goals: [],
  preferences: [],
  paused: false,
  research: { enabled: false, intervalHours: 24, allowWeb: false },
  createdAt: 1,
  updatedAt: 1,
};

test("no file or an empty file means no dot; a valid file round-trips", () => {
  assert.deepEqual(parseDotSettingsText(undefined), { ok: true, settings: null });
  assert.deepEqual(parseDotSettingsText("  "), { ok: true, settings: null });
  const parsed = parseDotSettingsText(serializeDotSettings(base));
  assert.deepEqual(parsed, { ok: true, settings: base });
});

test("invalid JSON, unknown fields and out-of-range values are reported, not repaired", () => {
  assert.equal(parseDotSettingsText("{").ok, false);
  const extra = parseDotSettingsText(JSON.stringify({ ...base, fullAccess: true }));
  assert.equal(extra.ok, false);
  const hours = parseDotSettingsText(JSON.stringify({ ...base, research: { ...base.research, intervalHours: 0 } }));
  assert.equal(hours.ok, false);
  assert.match(hours.ok ? "" : hours.error, /research\.intervalHours/);
  assert.equal(parseDotSettingsText(JSON.stringify({ ...base, name: "a\u0007b" })).ok, false);
  assert.equal(parseDotSettingsText(JSON.stringify({ ...base, name: "x".repeat(41) })).ok, false);
});

test("updates are bounded", () => {
  assert.equal(dotProfileUpdateSchema.safeParse({ enabled: true, name: "J", about: "", goals: Array(21).fill("g") }).success, false);
  assert.equal(dotProfileUpdateSchema.safeParse({ enabled: true, name: "J", about: "", goals: ["g"] }).success, true);
  assert.equal(dotResearchUpdateSchema.safeParse({ enabled: true, intervalHours: 169, allowWeb: false }).success, false);
  assert.equal(dotResearchUpdateSchema.safeParse({ enabled: true, intervalHours: 1, allowWeb: true }).success, true);
});

test("the dot ids are accepted main-agent profile ids", () => {
  assert.equal(mainAgentProfileIdSchema.safeParse("dot").success, true);
  assert.equal(mainAgentProfileIdSchema.safeParse("dot-research").success, true);
  assert.equal(mainAgentProfileIdSchema.safeParse("dot-anything").success, false);
});

test("instructions list goals and preferences on one line each; the research prompt follows web access", () => {
  const instructions = buildDotInstructions({
    ...base,
    goals: [{ id: "g", text: "Ship\nit" }],
    preferences: [{ id: "p", text: "Be brief", createdAt: 2 }],
  });
  assert.match(instructions, /- Ship it/);
  assert.match(instructions, /- Be brief/);
  assert.match(instructions, /Never handle passwords yourself/);
  assert.match(buildDotResearchPrompt(base), /Do not use the web/);
  assert.match(
    buildDotResearchPrompt({ ...base, research: { ...base.research, allowWeb: true } }),
    /You may search and read the web/,
  );
});

test("goals share one limit; standards and voice have their own", () => {
  const tooLong = Array.from({ length: 5 }, () => "g".repeat(450));
  assert.equal(dotProfileUpdateSchema.safeParse({ enabled: true, name: "J", about: "", goals: tooLong }).success, false);
  assert.equal(dotProfileUpdateSchema.safeParse({ enabled: true, name: "J", about: "", goals: tooLong.slice(0, 4) }).success, true);
  assert.equal(dotProfileUpdateSchema.safeParse({ enabled: true, name: "J", about: "a".repeat(2001), goals: [] }).success, false);
  assert.equal(goalsLength([" ab ", "c"]), 3);
});

test("the newest preferences that fit are used and the rest are named, never silently cut", () => {
  const preferences = Array.from({ length: 8 }, (_, i) => ({ id: `p${i}`, text: `pref ${i} ${"z".repeat(250)}`, createdAt: i }));
  const { used, dropped } = selectDotPreferences(preferences);
  assert.equal(used[0]?.id, "p7", "newest first");
  assert.ok(used.reduce((sum, p) => sum + p.text.length + 3, 0) <= DOT_PREFERENCES_BUDGET);
  assert.deepEqual(
    [...used, ...dropped].map((p) => p.id).sort(),
    preferences.map((p) => p.id).sort(),
  );
  assert.ok(dropped.every((p) => used.every((u) => u.createdAt > p.createdAt)), "only older ones are dropped");
  const plan = planDotInstructions({ ...base, preferences }, "research");
  assert.ok(plan.text.startsWith("Ask before anything"));
  assert.ok(plan.text.indexOf("proactive research") < plan.text.indexOf("You are Juniper"));
  assert.ok(plan.text.endsWith(`${dropped.length} older preferences are not used.`));
});

test("a research run is blocked for a missing, unreadable, off, paused or research-off dot", () => {
  assert.match(dotResearchBlockReason({ ok: true, settings: null }) ?? "", /not set up/);
  assert.match(dotResearchBlockReason({ ok: false, error: "x" }) ?? "", /could not be read/);
  assert.match(dotResearchBlockReason({ ok: true, settings: { ...base, enabled: false } }) ?? "", /turned off/);
  const on = { ...base, enabled: true, research: { ...base.research, enabled: true } };
  assert.match(dotResearchBlockReason({ ok: true, settings: { ...on, paused: true } }) ?? "", /paused/);
  assert.match(dotResearchBlockReason({ ok: true, settings: { ...on, research: { ...on.research, enabled: false } } }) ?? "", /research is turned off/);
  assert.equal(dotResearchBlockReason({ ok: true, settings: on }), null);
});
