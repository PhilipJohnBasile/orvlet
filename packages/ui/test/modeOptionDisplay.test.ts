// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/modeOptionDisplay.test.ts
// specs/command-sandbox.md ("Turbo permission mode"): every permission mode in the picker carries
// a label, an explanation and a distinct icon; Turbo's entry explains that it never asks.
import assert from "node:assert/strict";
import test from "node:test";
import { HandIcon, NotepadText, PencilIcon, RocketIcon, ShieldAlertIcon } from "lucide-react";
import { getOrvletAgentAvailableModes } from "@orvlet/shared";
import {
  ORVLET_MODE_OPTION_DESCRIPTION_IDS,
  ORVLET_MODE_OPTION_LABEL_IDS,
} from "../src/chat-input-toolbar/display-help.js";
import {
  getModeOptionDescriptionMessageId,
  resolveModeOptionIcon,
} from "../src/chat-input-toolbar/display.js";
import enUS from "../src/i18n/locales/en-US.js";

test("every agent mode has a picker label and explanation in en-US", () => {
  for (const mode of getOrvletAgentAvailableModes()) {
    const labelId = ORVLET_MODE_OPTION_LABEL_IDS.orvlet?.[mode.id];
    const descriptionId = ORVLET_MODE_OPTION_DESCRIPTION_IDS.orvlet?.[mode.id];
    assert.ok(labelId, `mode ${mode.id} has no picker label id`);
    assert.ok(descriptionId, `mode ${mode.id} has no picker description id`);
    assert.ok(enUS[labelId]?.trim(), `mode ${mode.id} label ${labelId} missing from en-US`);
    assert.ok(
      enUS[descriptionId]?.trim(),
      `mode ${mode.id} description ${descriptionId} missing from en-US`,
    );
    assert.equal(getModeOptionDescriptionMessageId("orvlet", { value: mode.id }), descriptionId);
  }
});

test("Turbo explains itself and never reads as Ask before changes", () => {
  assert.equal(
    enUS["mode.description.agent.turbo"],
    "Never asks. Runs everything, even outside the sandbox.",
  );
  assert.equal(resolveModeOptionIcon("turbo"), RocketIcon);
  assert.equal(resolveModeOptionIcon("yolo"), ShieldAlertIcon);
  assert.equal(resolveModeOptionIcon("build"), HandIcon);
  assert.equal(resolveModeOptionIcon("plan"), NotepadText);
  assert.equal(resolveModeOptionIcon("edit"), PencilIcon);
});
