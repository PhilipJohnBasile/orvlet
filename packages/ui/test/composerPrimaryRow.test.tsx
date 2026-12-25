// specs/composer-controls.md, "Control grouping" (composer declutter, 2026-12-13): the composer's
// primary row keeps attach, permission, model, thinking, Options, dictation (icon only) and
// Send/Stop, with no vertical dividers; Live voice, the normal-headroom context meter, generation
// defaults, the task preset note and speculation live in Options. The full composer module cannot
// be imported under Node (image assets), so the row contract is read from its memoized nodes with
// the TypeScript AST, and the moved controls are rendered for real inside V4ComposerOptions.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import * as ts from "typescript";
import { TooltipProvider } from "../src/components/ui/tooltip.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { INITIAL_DICTATION_STATE } from "../src/lib/dictationState.js";
import { DictationButton } from "../src/voice/DictationControls.js";
import { ComposerTaskPresetNote } from "../src/v4/composer/ComposerTaskPresetNote.js";
import {
  ComposerOptionsRow,
  ComposerOptionsSection,
  V4ComposerOptions,
} from "../src/v4/composer/V4ComposerOptions.js";
import { V4ComposerVoiceModeButton } from "../src/v4/composer/V4ComposerVoiceModeButton.js";
import { registerVoiceMode, type VoiceModeControls } from "../src/lib/voiceModeRegistry.js";

const document = testDom.window.document;

async function composerMemos(): Promise<Map<string, string>> {
  const sourceText = await readFile(new URL("../src/v4/ConversationComposer.tsx", import.meta.url), "utf8");
  const source = ts.createSourceFile("ConversationComposer.tsx", sourceText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const memos = new Map<string, string>();
  const visit = (node: ts.Node): void => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer &&
      ts.isCallExpression(node.initializer) &&
      node.initializer.expression.getText(source) === "useMemo" &&
      node.initializer.arguments[0]
    ) {
      memos.set(node.name.text, node.initializer.arguments[0].getText(source));
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  for (const name of ["leadingActionsNode", "submitControlNode", "modelControlsSectionNode", "composerOptionsControlsNode"]) {
    assert.ok(memos.has(name), `${name} keeps its memoized node`);
  }
  return memos;
}

test("the primary row has no vertical dividers and keeps its primary controls", async () => {
  const memos = await composerMemos();
  const leading = memos.get("leadingActionsNode")!;
  const submit = memos.get("submitControlNode")!;
  const modelSection = memos.get("modelControlsSectionNode")!;
  for (const [name, body] of [["leadingActionsNode", leading], ["submitControlNode", submit], ["modelControlsSectionNode", modelSection]] as const) {
    assert.doesNotMatch(body, /\bw-px\b/u, `${name} has no hairline divider`);
  }
  // Permission chip and the host's extra action lead; model controls (model, thinking, Options) and Send follow.
  assert.match(leading, /<V4ComposerModeSwitch/u);
  assert.match(leading, /\{toolbarExtraAction\}/u);
  assert.match(submit, /\{modelControlsSectionNode\}/u);
  assert.match(modelSection, /<V4ComposerModelControls/u);
  assert.match(submit, /TID_V4_COMPOSER_SEND/u);
  assert.match(submit, /TID_V4_STOP/u);
  // Dictation is icon only: no showLabel in the composer.
  const dictation = submit.match(/<V4ComposerDictationButton[^>]*\/>/u)?.[0];
  assert.ok(dictation, "dictation stays in the primary row");
  assert.doesNotMatch(dictation, /showLabel/u);
  // Controls sit 4px apart at the row level (gap-1), not 2px.
  assert.doesNotMatch(submit.split("{modelControlsSectionNode}")[0]!, /\bgap-0\.5\b/u);
  assert.match(modelSection, /className="flex min-w-0 max-w-full shrink items-center gap-1 /u);
});

test("the moved controls are out of the primary row and in Options", async () => {
  const memos = await composerMemos();
  const leading = memos.get("leadingActionsNode")!;
  const submit = memos.get("submitControlNode")!;
  const modelSection = memos.get("modelControlsSectionNode")!;
  const options = memos.get("composerOptionsControlsNode")!;
  const row = `${leading}\n${submit}\n${modelSection}`;
  for (const marker of ["composer-generation-defaults", "composer-speculation", "<ComposerTaskPresetNote", "<ComposerContextUsageBar"]) {
    assert.equal(row.includes(marker), false, `${marker} is not in the primary row`);
  }
  // Live voice returns to the row only while voice mode runs (so "End live voice" stays one click away).
  assert.match(submit, /\{voiceModeRunning \? <V4ComposerVoiceModeButton/u);
  assert.match(options, /voiceModeRunning \? null : \(\s*<ComposerOptionsRow label="Voice conversation">\s*<V4ComposerVoiceModeButton/u);
  assert.match(options, /<ComposerOptionsRow label="Generation defaults">\s*<span\s+data-testid="composer-generation-defaults"/u);
  assert.match(options, /<ComposerOptionsRow label="Task preset">\s*<ComposerTaskPresetNote/u);
  assert.match(options, /<ComposerOptionsRow label="Speculation">\s*<span\s+data-testid="composer-speculation"/u);
  assert.match(options, /\{snapshot\.config\.agentProfile\.generationDefaults\.speculation\} · per request/u);
  // The normal-headroom meter is an Options row (both the built-in and the external-agent Options).
  assert.match(memos.get("contextWindowMeterNode") ?? "", /<ComposerContextUsageBar\s+inline/u);
  assert.match(modelSection, /contextWindowControl=\{contextWindowMeterNode\}/u);
  assert.match(modelSection, /<ComposerOptionsRow label="Context window"[^>]*>\s*\{contextWindowMeterNode\}/u);
});

test("the composer dictation button is icon only and keeps its accessible name", async () => {
  const root = createRoot(document.getElementById("root")!);
  const dictation = {
    state: INITIAL_DICTATION_STATE,
    available: true,
    toggle() {},
    begin() {},
    stop() {},
    cancel() {},
    dismiss() {},
    openPrivacySettings() {},
  };
  try {
    await act(async () => {
      root.render(
        <TooltipProvider>
          <DictationButton dictation={dictation} testId="v4-composer-dictation" />
        </TooltipProvider>,
      );
    });
    const button = document.querySelector<HTMLButtonElement>('[data-testid="v4-composer-dictation"]');
    assert.ok(button);
    assert.equal(button.getAttribute("aria-label"), "Dictate");
    const visible = [...button.querySelectorAll("span")].filter((span) => !span.classList.contains("sr-only"));
    assert.equal(visible.some((span) => span.textContent === "Dictate"), false, "no visible text label");
  } finally {
    await act(async () => root.unmount());
  }
});

test("the moved controls are hidden while Options is closed and shown in labelled rows after it opens", async () => {
  const root = createRoot(document.getElementById("root")!);
  const choices: string[] = [];
  try {
    await act(async () => {
      root.render(
        <OrvletIntlProvider>
          <TooltipProvider>
            <div className="chat-composer-region">
              <V4ComposerOptions disabled={false}>
                <ComposerOptionsSection title="Models">
                  <ComposerOptionsRow label="Generation defaults">
                    <span data-testid="composer-generation-defaults">temperature 0.25 · top-p 0.8</span>
                  </ComposerOptionsRow>
                  <ComposerOptionsRow label="Task preset">
                    <ComposerTaskPresetNote
                      presetName="Chat preset"
                      knobs={[]}
                      usingDefaults={false}
                      onUseModelDefaults={() => choices.push("defaults")}
                      onUseTunedPreset={() => choices.push("preset")}
                    />
                  </ComposerOptionsRow>
                  <ComposerOptionsRow label="Speculation">
                    <span data-testid="composer-speculation" data-speculation="off">off · per request</span>
                  </ComposerOptionsRow>
                </ComposerOptionsSection>
                <ComposerOptionsSection title="Workspace">
                  <ComposerOptionsRow label="Voice conversation">
                    <button type="button" data-testid="v4-composer-voice-mode">Live voice</button>
                  </ComposerOptionsRow>
                </ComposerOptionsSection>
              </V4ComposerOptions>
            </div>
          </TooltipProvider>
        </OrvletIntlProvider>,
      );
    });
    // Closed Options shows none of the moved controls (its panel is either not mounted yet or hidden).
    const closedPanel = document.querySelector<HTMLElement>('[data-testid="v4-composer-options-panel"]');
    for (const testId of ["composer-generation-defaults", "composer-task-preset", "composer-speculation", "v4-composer-voice-mode"]) {
      const control = document.querySelector(`[data-testid="${testId}"]`);
      assert.ok(!control || (closedPanel?.classList.contains("hidden") && closedPanel.contains(control)), `${testId} is hidden while Options is closed`);
    }
    const trigger = document.querySelector<HTMLButtonElement>('[data-testid="v4-composer-options"]');
    assert.ok(trigger);
    await act(async () => trigger.click());
    const openPanel = document.querySelector<HTMLElement>('[data-testid="v4-composer-options-panel"]')!;
    assert.equal(openPanel.classList.contains("hidden"), false, "Options opens");
    // The panel fits the window (2026-12-13 Electron pass: it ran 88px off the top of 1280x820):
    // its height is capped by the room Radix reports to the collision boundary and it scrolls.
    assert.match(
      openPanel.className,
      /(?:^|\s)max-h-\[min\(70vh,var\(--radix-popover-content-available-height,70vh\)\)\](?:\s|$)/u,
      "Options height is capped by the available height",
    );
    assert.match(openPanel.className, /(?:^|\s)overflow-y-auto(?:\s|$)/u, "Options rows scroll inside the panel");
    assert.equal(openPanel.tabIndex, -1, "the focused panel itself scrolls with the arrow keys");
    for (const [testId, label] of [
      ["composer-generation-defaults", "Generation defaults"],
      ["composer-task-preset", "Task preset"],
      ["composer-speculation", "Speculation"],
      ["v4-composer-voice-mode", "Voice conversation"],
    ] as const) {
      const control = openPanel.querySelector(`[data-testid="${testId}"]`);
      assert.ok(control, `${testId} is in Options`);
      const rowLabel = control.closest(".composer-options-slot")?.parentElement?.firstElementChild?.textContent;
      assert.equal(rowLabel, label, `${testId} sits in the "${label}" row`);
    }
    openPanel.querySelector<HTMLButtonElement>('[data-testid="composer-task-preset-choice"]')!.click();
    assert.deepEqual(choices, ["defaults"]);
  } finally {
    await act(async () => root.unmount());
  }
});

/** Closed Options: the trigger is collapsed and its panel is hidden (or not mounted). */
function optionsClosed(): boolean {
  const trigger = document.querySelector('[data-testid="v4-composer-options"]');
  const panel = document.querySelector('[data-testid="v4-composer-options-panel"]');
  return trigger?.getAttribute("aria-expanded") === "false" && (!panel || panel.classList.contains("hidden"));
}

// specs/composer-controls.md, "Control grouping": starting Live voice from Options moves its button to the primary
// row, so its Options row leaves. Options closes and keyboard focus returns to the composer's editor instead of
// dropping to the page with the removed row.
test("starting Live voice from Options closes Options and returns focus to the editor", async () => {
  const root = createRoot(document.getElementById("root")!);
  const toggles: string[] = [];
  let controls: VoiceModeControls = {
    sessionId: "task-voice",
    phase: "off",
    focused: true,
    toggle: () => {
      toggles.push("toggle");
      controls = { ...controls, phase: "starting" };
      registration.update(controls);
    },
    start() {},
  };
  const registration = registerVoiceMode(controls);
  function Composer() {
    return (
      <div className="chat-composer-region">
        <div data-testid="v4-composer-input" tabIndex={0} contentEditable suppressContentEditableWarning>
          Draft stays
        </div>
        <V4ComposerOptions disabled={false}>
          <ComposerOptionsSection title="Workspace">
            <ComposerOptionsRow label="Voice conversation">
              <V4ComposerVoiceModeButton sessionId="task-voice" />
            </ComposerOptionsRow>
          </ComposerOptionsSection>
        </V4ComposerOptions>
      </div>
    );
  }
  try {
    await act(async () => {
      root.render(
        <OrvletIntlProvider>
          <TooltipProvider>
            <Composer />
          </TooltipProvider>
        </OrvletIntlProvider>,
      );
    });
    const trigger = document.querySelector<HTMLButtonElement>('[data-testid="v4-composer-options"]')!;
    await act(async () => trigger.click());
    const panel = document.querySelector<HTMLElement>('[data-testid="v4-composer-options-panel"]')!;
    assert.equal(panel.classList.contains("hidden"), false, "Options is open");
    const voice = panel.querySelector<HTMLButtonElement>('[data-testid="v4-composer-voice-mode"]')!;
    assert.ok(voice, "Live voice is an Options row");
    await act(async () => voice.focus());
    assert.equal(document.activeElement, voice);
    await act(async () => voice.click());
    assert.deepEqual(toggles, ["toggle"], "voice mode starts once");
    assert.equal(optionsClosed(), true, "Options closes");
    assert.equal(
      document.activeElement,
      document.querySelector('[data-testid="v4-composer-input"]'),
      "focus is back in the composer's editor, not on the page body",
    );
    assert.equal(document.querySelector('[data-testid="v4-composer-input"]')?.textContent?.trim(), "Draft stays");
  } finally {
    registration.unregister();
    await act(async () => root.unmount());
  }
});

test("Escape in Options returns focus to the editor", async () => {
  const root = createRoot(document.getElementById("root")!);
  try {
    await act(async () => {
      root.render(
        <OrvletIntlProvider>
          <TooltipProvider>
            <div className="chat-composer-region">
              <div data-testid="v4-composer-input" tabIndex={0} />
              <V4ComposerOptions disabled={false}>
                <ComposerOptionsSection title="Models">
                  <ComposerOptionsRow label="Speculation">
                    <button type="button" data-testid="composer-speculation">off</button>
                  </ComposerOptionsRow>
                </ComposerOptionsSection>
              </V4ComposerOptions>
            </div>
          </TooltipProvider>
        </OrvletIntlProvider>,
      );
    });
    await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="v4-composer-options"]')!.click());
    const row = document.querySelector<HTMLButtonElement>('[data-testid="composer-speculation"]')!;
    await act(async () => row.focus());
    await act(async () => {
      row.dispatchEvent(new testDom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    assert.equal(optionsClosed(), true, "Options closes");
    assert.equal(document.activeElement, document.querySelector('[data-testid="v4-composer-input"]'));
  } finally {
    await act(async () => root.unmount());
  }
});
