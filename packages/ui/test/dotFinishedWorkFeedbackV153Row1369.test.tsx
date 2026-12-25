// specs/dot-finished-work-feedback-row1369-2026-09-30.md.
import "./domGlobals.js";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import {
  buildDotInstructions,
  buildDotResearchInstructions,
  DOT_MAIN_AGENT_PROFILE_ID,
  DOT_RESEARCH_AGENT_PROFILE_ID,
  parseDotSettingsText,
} from "@orvlet/shared/dots";
import { createDotService } from "../../services/src/dots/dotService.js";
import { DotFinishedWorkFeedbackAction, canTeachDotFromTurn } from "../src/v4/DotFinishedWorkFeedbackAction.js";
import { testDom } from "./domGlobals.js";

const document = testDom.window.document;
const wait = () => new Promise((resolve) => setTimeout(resolve, 10));
const flush = () => act(async () => wait());

function find<T extends Element>(selector: string): T {
  const element = document.querySelector<T>(selector);
  assert.ok(element, `Expected ${selector}`);
  return element;
}

async function click(selector: string): Promise<void> {
  await act(async () => {
    find<HTMLButtonElement>(selector).click();
    await wait();
  });
}

async function enterPreference(value: string): Promise<void> {
  const textarea = find<HTMLTextAreaElement>('[data-testid="dot-finished-work-feedback-input"]');
  const setter = Object.getOwnPropertyDescriptor(testDom.window.HTMLTextAreaElement.prototype, "value")!.set!;
  await act(async () => {
    setter.call(textarea, value);
    textarea.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
  });
}

async function setup(input: {
  onSave: (text: string) => Promise<void>;
  profileId?: string;
  turnRunning?: boolean;
  assistantMessageId?: string;
}) {
  const container = document.getElementById("root")!;
  const root = createRoot(container);
  await act(async () =>
    root.render(
      <DotFinishedWorkFeedbackAction
        onSave={input.onSave}
        profileId={input.profileId ?? DOT_MAIN_AGENT_PROFILE_ID}
        turnRunning={input.turnRunning ?? false}
        assistantMessageId={input.assistantMessageId ?? "assistant-message-1"}
      />,
    ),
  );
  return { container, root };
}

async function withHostDot<T>(run: (input: { directory: string; dot: ReturnType<typeof createDotService> }) => Promise<T>): Promise<T> {
  const directory = await mkdtemp(join(tmpdir(), "orvlet-dot-feedback-row1369-"));
  const dot = createDotService({
    automations: { listAutomations: async () => [] } as never,
    tasks: {} as never,
    settingsPath: join(directory, "dot.json"),
    researchWorkspacePath: directory,
  });
  try {
    await dot.saveProfile({ enabled: true, name: "Juniper", about: "", goals: [] });
    return await run({ directory, dot });
  } finally {
    dot.dispose();
    await rm(directory, { recursive: true, force: true });
  }
}

test("completed Bot feedback requires an explicit user Save and persists only the user's preference", async () => {
  await withHostDot(async ({ directory, dot }) => {
    const { container, root } = await setup({
      onSave: async (text) => {
        await dot.addFeedback({ text });
      },
    });
    try {
      await flush();
      const before = await dot.getDot();
      assert.deepEqual(before.settings?.preferences, [], "rendering or opening feedback never saves automatically");
      await click('[data-testid="dot-finished-work-feedback-open"]');
      assert.deepEqual((await dot.getDot()).settings?.preferences, [], "opening the form is not a persistent update");

      const save = find<HTMLButtonElement>('[data-testid="dot-finished-work-feedback-save"]');
      assert.equal(save.disabled, true, "empty input cannot be saved");
      assert.match(find<HTMLElement>('[data-testid="dot-finished-work-feedback-dialog"]').textContent ?? "", /future runs/u);

      await enterPreference("  Include file paths with line numbers  ");
      assert.equal(find<HTMLButtonElement>('[data-testid="dot-finished-work-feedback-save"]').disabled, false);
      await click('[data-testid="dot-finished-work-feedback-save"]');

      const deadline = Date.now() + 5000;
      while (!document.querySelector('[data-testid="dot-finished-work-feedback-saved"]') && Date.now() < deadline) {
        await flush();
      }
      find('[data-testid="dot-finished-work-feedback-saved"]');
      const serialized = await readFile(join(directory, "dot.json"), "utf8");
      const parsed = parseDotSettingsText(serialized);
      assert.equal(parsed.ok, true);
      assert.deepEqual(parsed.ok ? parsed.settings?.preferences.map((preference) => preference.text) : [], [
        "Include file paths with line numbers",
      ]);
      if (parsed.ok && parsed.settings) {
        assert.match(buildDotInstructions(parsed.settings), /Include file paths with line numbers/u);
        assert.match(buildDotResearchInstructions(parsed.settings), /Include file paths with line numbers/u);
      }
      assert.doesNotMatch(serialized, /assistant answer content/u, "assistant output is not copied into standing preferences");
      assert.equal(document.querySelector('[data-testid="dot-finished-work-feedback-dialog"]'), null);
      assert.equal(document.querySelector('[data-testid="dot-finished-work-feedback-saved"]')?.textContent, "Preference saved");
      await click('[data-testid="dot-finished-work-feedback-open"]');
      assert.equal(find<HTMLTextAreaElement>('[data-testid="dot-finished-work-feedback-input"]').value, "");
      await click('[data-testid="dot-finished-work-feedback-cancel"]');
    } finally {
      await act(async () => root.unmount());
      container.replaceChildren();
    }
  });
});

test("feedback eligibility is limited to completed responses from the built-in Bot profiles", () => {
  assert.equal(canTeachDotFromTurn({ profileId: DOT_MAIN_AGENT_PROFILE_ID, turnRunning: false, assistantMessageId: "m1" }), true);
  assert.equal(canTeachDotFromTurn({ profileId: DOT_RESEARCH_AGENT_PROFILE_ID, turnRunning: false, assistantMessageId: "m2" }), true);
  assert.equal(canTeachDotFromTurn({ profileId: "reviewer", turnRunning: false, assistantMessageId: "m3" }), false);
  assert.equal(canTeachDotFromTurn({ profileId: "custom:dot", turnRunning: false, assistantMessageId: "m4" }), false);
  assert.equal(canTeachDotFromTurn({ profileId: DOT_MAIN_AGENT_PROFILE_ID, turnRunning: true, assistantMessageId: "m5" }), false);
  assert.equal(canTeachDotFromTurn({ profileId: DOT_MAIN_AGENT_PROFILE_ID, turnRunning: false }), false);
});

test("a failed save keeps the user-authored draft open for retry", async () => {
  const calls: string[] = [];
  const { container, root } = await setup({ onSave: async (text) => {
    calls.push(text);
    throw new Error("provider details are deliberately not shown");
  } });
  try {
    await flush();
    await click('[data-testid="dot-finished-work-feedback-open"]');
    await enterPreference("Use concise headings");
    await click('[data-testid="dot-finished-work-feedback-save"]');

    assert.deepEqual(calls, ["Use concise headings"]);
    assert.equal(find<HTMLTextAreaElement>('[data-testid="dot-finished-work-feedback-input"]').value, "Use concise headings");
    assert.equal(find<HTMLElement>('[data-testid="dot-finished-work-feedback-error"]').textContent, "Could not save the Bot preference. Try again.");
  } finally {
    await act(async () => root.unmount());
    container.replaceChildren();
  }
});
