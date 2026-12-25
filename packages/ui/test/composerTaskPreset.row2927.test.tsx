import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
import { composerTaskKind, composerTaskPresetView } from "../src/v4/composer/composerTaskPreset.js";

const preset = {
  version: 1 as const,
  modelKey: "library/m",
  task: "chat" as const,
  knobs: { temperature: 0.3, contextLength: 8192, promptCacheRetention: "5m" as const },
  reason: "quality" as const,
  baselinePassRate: 0.5,
  presetPassRate: 0.8,
  baselineTokensPerSecond: 40,
  presetTokensPerSecond: 44,
  budgetSeconds: 900,
  engineVersion: "1",
  modelSignature: "library/m",
  createdAt: 1,
  knobEffects: [
    { knob: "temperature", value: 0.3, passRate: 0.75, tokensPerSecond: 41, measurement: "knob" as const },
    { knob: "contextLength", value: 8192, passRate: 0.8, tokensPerSecond: 44, measurement: "combined" as const },
  ],
};

test("a draft is classified the way the request will be", () => {
  const base = { text: "hello", attachmentBytes: 0, reasoningLevel: "off", withheldTools: [] as string[] };
  assert.equal(composerTaskKind(base), "coding");
  assert.equal(composerTaskKind({ ...base, text: "x".repeat(100_000) }), "longDocuments");
  assert.equal(composerTaskKind({ ...base, withheldTools: ["Edit", "Write", "MultiEdit", "apply_patch", "Bash", "Shell", "notebook"] }), "tools");
  const allTools = ["Edit", "Write", "MultiEdit", "apply_patch", "Bash", "Shell", "notebook", "Read", "Grep", "WebSearch"];
  assert.equal(composerTaskKind({
    ...base,
    withheldTools: allTools,
    reasoningLevel: "default",
  }), "chat");
  assert.equal(composerTaskKind({
    ...base,
    withheldTools: allTools,
    reasoningLevel: "disabled",
  }), "chat");
  assert.equal(composerTaskKind({
    ...base,
    withheldTools: allTools,
    reasoningLevel: "high",
  }), "reasoning");
  assert.equal(composerTaskKind({
    ...base,
    withheldTools: allTools,
    attachmentNames: ["receipt.png"],
    text: "Extract the total from this receipt",
  }), "vision-perception");
  assert.equal(composerTaskKind({
    ...base,
    attachmentNames: ["invoice.jpg"],
    text: "OCR this invoice",
  }), "vision-perception");
});

test("the composer note names the preset, each knob, and its measured effect", async () => {
  // The note is the "Task preset" row of the composer's Options panel (specs/composer-controls.md,
  // "Control grouping"): open Options first, as a user does.
  const { createRoot } = await import("react-dom/client");
  const { ComposerTaskPresetNote } = await import("../src/v4/composer/ComposerTaskPresetNote.js");
  const { ComposerOptionsRow, ComposerOptionsSection, V4ComposerOptions } = await import("../src/v4/composer/V4ComposerOptions.js");
  const { TooltipProvider } = await import("../src/components/ui/tooltip.js");
  const document = testDom.window.document;
  const view = composerTaskPresetView(preset, false);
  const choices: string[] = [];
  const root = createRoot(document.getElementById("root")!);
  try {
    await act(async () => {
      root.render(
        createElement(TooltipProvider, null,
          createElement(V4ComposerOptions, { disabled: false },
            createElement(ComposerOptionsSection, { title: "Models" },
              createElement(ComposerOptionsRow, { label: "Task preset" },
                createElement(ComposerTaskPresetNote, {
                  presetName: view.presetName,
                  knobs: view.knobs,
                  usingDefaults: false,
                  onUseModelDefaults: () => choices.push("defaults"),
                  onUseTunedPreset: () => choices.push("preset"),
                }),
              ),
            ),
          ),
        ),
      );
    });
    const trigger = document.querySelector<HTMLButtonElement>("[data-testid='v4-composer-options']");
    assert.ok(trigger, "the Options trigger is in the primary row");
    await act(async () => trigger.click());
    const panel = document.querySelector<HTMLElement>("[data-testid='v4-composer-options-panel']");
    assert.equal(panel?.classList.contains("hidden"), false, "Options is open");
    const note = panel?.querySelector("[data-testid='composer-task-preset']");
    assert.match(note?.textContent ?? "", /Chat preset/);
    assert.match(note?.textContent ?? "", /temperature 0.3: suite 75%, 41.0 tok\/s/);
    assert.match(note?.textContent ?? "", /context length 8192: combined suite 80%, 44.0 tok\/s/);
    assert.match(note?.textContent ?? "", /prompt-cache retention 5m: combined suite 80%, 44.0 tok\/s/);
    const button = note?.querySelector("[data-testid='composer-task-preset-choice']");
    assert.equal(button?.textContent, "Use model defaults");
    await act(async () => {
      (button as HTMLButtonElement).click();
    });
    assert.deepEqual(choices, ["defaults"]);
  } finally {
    await act(async () => root.unmount());
  }
});
