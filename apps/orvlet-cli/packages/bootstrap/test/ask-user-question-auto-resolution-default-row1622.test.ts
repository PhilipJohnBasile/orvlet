// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/ask-user-question-auto-resolution-default-row1622.test.ts
// Row 1622 (owner decision 2026-10-20; specs/settings-structure.md): unanswered-question
// auto-continue ships ON by default. A fresh profile (no stored setting) arms AskUserQuestion
// auto-resolution; an explicit off never arms; permission/plan (kind "other") never arm.
import assert from "node:assert/strict";
import test from "node:test";
import { appSettingsSchema } from "@orvlet/shared";
import {
  V4InteractionRegistry,
  type V4InteractionAnswer,
  type V4InteractionAutoResolution,
} from "../src/orvlet-protocol-v4/interaction-registry.ts";

const WAIT = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function fastRegistry() {
  return new V4InteractionRegistry({ hiddenGraceMs: 30, autoResolutionMs: 90 });
}

function track(registry: V4InteractionRegistry, kind: "askUserQuestion" | "other") {
  const answers: V4InteractionAnswer[] = [];
  const states: V4InteractionAutoResolution[] = [];
  registry.register(`interaction-${kind}-${states.length}-${Math.random()}`, (answer) => answers.push(answer), {
    sessionId: `sess-${kind}`,
    kind,
    onAutoResolutionUpdated: (state) => {
      states.push(state);
    },
  });
  return { answers, states };
}

test("a fresh profile's unset setting defaults on and arms a question", async () => {
  // The fresh-profile link: no stored key parses to on.
  assert.equal(appSettingsSchema.parse({}).askUserQuestionAutoResolutionEnabled, true);
  const registry = fastRegistry();
  await registry.initializeAskUserQuestionAutoResolutionEnabled(
    appSettingsSchema.parse({}).askUserQuestionAutoResolutionEnabled,
  );
  const { answers, states } = track(registry, "askUserQuestion");
  assert.equal(states[0]?.state, "hiddenGrace", "the question armed under the default");
  await WAIT(160);
  assert.deepEqual(answers, [{ action: "accept", content: { answers: {} } }], "auto-continued exactly once with empty answers");
});

test("the registry default (no preference applied yet) arms a question", async () => {
  const registry = fastRegistry();
  const { answers, states } = track(registry, "askUserQuestion");
  assert.equal(states[0]?.state, "hiddenGrace");
  await WAIT(160);
  assert.equal(answers.length, 1);
});

test("an explicit off is respected: nothing arms and nothing auto-continues", async () => {
  assert.equal(
    appSettingsSchema.parse({ askUserQuestionAutoResolutionEnabled: false }).askUserQuestionAutoResolutionEnabled,
    false,
  );
  const registry = fastRegistry();
  await registry.setAskUserQuestionAutoResolutionEnabled(false);
  const { answers, states } = track(registry, "askUserQuestion");
  await WAIT(160);
  assert.deepEqual(states, [], "no countdown was armed");
  assert.deepEqual(answers, [], "the question still waits for the user");
});

test("an explicit on after off arms questions asked afterwards", async () => {
  assert.equal(
    appSettingsSchema.parse({ askUserQuestionAutoResolutionEnabled: true }).askUserQuestionAutoResolutionEnabled,
    true,
  );
  const registry = fastRegistry();
  await registry.setAskUserQuestionAutoResolutionEnabled(false);
  await registry.setAskUserQuestionAutoResolutionEnabled(true);
  const { answers, states } = track(registry, "askUserQuestion");
  assert.equal(states[0]?.state, "hiddenGrace");
  await WAIT(160);
  assert.equal(answers.length, 1);
});

test("disabling snoozes a waiting question instead of letting it fire", async () => {
  const registry = fastRegistry();
  const { answers, states } = track(registry, "askUserQuestion");
  assert.equal(states[0]?.state, "hiddenGrace");
  const snoozed = await registry.setAskUserQuestionAutoResolutionEnabled(false);
  assert.equal(snoozed, 1, "the waiting question was snoozed");
  await WAIT(160);
  assert.deepEqual(answers, [], "a snoozed question never auto-continues");
  assert.equal(states.at(-1)?.state, "snoozed");
});

test("permission and plan requests (kind other) never arm, default or explicit on", async () => {
  for (const applyPreference of [undefined, true] as const) {
    const registry = fastRegistry();
    if (applyPreference !== undefined) {
      await registry.setAskUserQuestionAutoResolutionEnabled(applyPreference);
    }
    const { answers, states } = track(registry, "other");
    await WAIT(160);
    assert.deepEqual(states, [], `kind other never arms (preference ${String(applyPreference)})`);
    assert.deepEqual(answers, [], "kind other never auto-continues");
  }
});
