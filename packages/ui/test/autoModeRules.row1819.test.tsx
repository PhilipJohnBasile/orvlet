// Run with (from packages/ui): node --import tsx --experimental-test-module-mocks --test test/autoModeRules.row1819.test.tsx
// Row 1819 (specs/approval-reviewer.md, "Auto mode rules"): Settings → Command sandbox → Auto mode
// shows the reviewer's allow, soft-deny and hard-deny rules next to the defaults, saves edits,
// resets to the defaults and lists recent auto-mode denials. Only the settings hook is a fake.
import "./domGlobals.js";
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { ApprovalReviewerSettingsUpdate, ApprovalReviewerSettingsView } from "@orvlet/shared/approval-reviewer";
import { testDom } from "./domGlobals.js";

let view: ApprovalReviewerSettingsView;
const saved: ApprovalReviewerSettingsUpdate[] = [];
mock.module(new URL("../src/hooks/useApprovalReviewerSettings.ts", import.meta.url), {
  namedExports: {
    useApprovalReviewerSettings: () => ({
      view,
      unavailable: false,
      error: null,
      save: async (update: ApprovalReviewerSettingsUpdate) => {
        saved.push(update);
      },
    }),
  },
});

const { AutoModeRulesSection, parseRuleDraft, rulesWith } = await import("../src/settings/AutoModeRulesSection.js");
const { DEFAULT_REVIEWER_ALLOW_RULES } = await import("@orvlet/shared/approval-reviewer-rules");

function setView(rules?: object, denials: ApprovalReviewerSettingsView["recentDenials"] = []): void {
  view = {
    filePath: "/home/u/.orvlet/cli/approval-reviewer.json",
    settings: { version: 1, mode: "auto_review", instructions: "Be careful", ...(rules ? { rules } : {}) } as never,
    recentDenials: denials,
  };
}

async function mount() {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  await act(async () => root.render(<AutoModeRulesSection />));
  return { container, unmount: () => act(async () => root.unmount()) };
}

const type = async (element: HTMLTextAreaElement, text: string) => {
  const setter = Object.getOwnPropertyDescriptor(testDom.window.HTMLTextAreaElement.prototype, "value")!.set!;
  await act(async () => {
    setter.call(element, text);
    element.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
  });
};

test("draft parsing and the rules to save", () => {
  assert.deepEqual(parseRuleDraft("a\n\nb\na", "allow"), { entries: ["a", "b"], invalid: [] });
  assert.equal(parseRuleDraft("Bash(npm publish*)\nnot a rule (((", "hardDeny").invalid.length, 1);
  assert.deepEqual(rulesWith({ allow: ["x"], softDeny: ["y"] }, "allow", undefined), { softDeny: ["y"] });
  assert.deepEqual(rulesWith(undefined, "hardDeny", ["Bash(rm*)"]), { hardDeny: ["Bash(rm*)"] });
});

test("the tab shows each list with its text, the defaults beside it, the built-in limits and the recent denials", async () => {
  saved.length = 0;
  setView(undefined, [
    { at: "2026-10-24T10:00:00.000Z", toolName: "Bash", risk: "high", reason: "Deletes the build output.", subject: "rm -rf dist" },
  ]);
  const { container, unmount } = await mount();
  try {
    const allow = container.querySelector<HTMLTextAreaElement>('[data-testid="auto-rules-allow"]')!;
    assert.equal(allow.value, DEFAULT_REVIEWER_ALLOW_RULES.join("\n"), "the editor starts from the defaults");
    assert.match(container.querySelector('[data-testid="auto-rules-allow-defaults"]')!.textContent ?? "", /Read-only Git commands/u);
    assert.match(container.querySelector('[data-testid="auto-rules-softDeny-defaults"]')!.textContent ?? "", /Installing or updating software/u);
    assert.match(container.querySelector('[data-testid="auto-rules-builtin-hard-deny"]')!.textContent ?? "", /Credentials, secrets and keychains/u);
    assert.equal(container.querySelector<HTMLTextAreaElement>('[data-testid="auto-rules-hardDeny"]')!.value, "");
    assert.equal(container.querySelector<HTMLButtonElement>('[data-testid="auto-rules-allow-reset"]')!.disabled, true, "already the defaults");
    const denials = container.querySelector('[data-testid="auto-rules-denials"]')!.textContent ?? "";
    assert.match(denials, /rm -rf dist/u);
    assert.match(denials, /Deletes the build output\./u);
    assert.match(denials, /high risk/u);
  } finally {
    await unmount();
  }
});

test("editing and saving a list keeps the other fields; reset removes only that list; reset all sends null", async () => {
  saved.length = 0;
  setView({ softDeny: ["Pushing to a remote"] });
  const { container, unmount } = await mount();
  try {
    await type(container.querySelector<HTMLTextAreaElement>('[data-testid="auto-rules-hardDeny"]')!, "Bash(npm publish*)\nWebFetch(*.internal.example*)");
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="auto-rules-hardDeny-save"]')!.click());
    assert.deepEqual(saved.at(-1), {
      mode: "auto_review",
      instructions: "Be careful",
      rules: { softDeny: ["Pushing to a remote"], hardDeny: ["Bash(npm publish*)", "WebFetch(*.internal.example*)"] },
    });
    // An unusable hard-deny rule is named and cannot be saved.
    await type(container.querySelector<HTMLTextAreaElement>('[data-testid="auto-rules-hardDeny"]')!, "this is (((");
    assert.match(container.querySelector('[data-testid="auto-rules-hardDeny-error"]')!.textContent ?? "", /Not usable/u);
    assert.equal(container.querySelector<HTMLButtonElement>('[data-testid="auto-rules-hardDeny-save"]')!.disabled, true);
    // The edited soft-deny list can be reset to its default on its own.
    const reset = container.querySelector<HTMLButtonElement>('[data-testid="auto-rules-softDeny-reset"]')!;
    assert.equal(reset.disabled, false);
    await act(async () => reset.click());
    assert.deepEqual(saved.at(-1)?.rules, {});
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="auto-rules-reset-all"]')!.click());
    assert.equal(saved.at(-1)?.rules, null);
  } finally {
    await unmount();
  }
});

const { PermissionsTabs } = await import("../src/settings/PermissionsTabs.js");

test("Settings has an Auto mode tab next to Permission rules", async () => {
  setView(undefined, []);
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  try {
    await act(async () => root.render(<PermissionsTabs />));
    const tabs = [...container.querySelectorAll('[role="tab"]')].map((tab) => tab.textContent?.trim());
    assert.deepEqual(tabs, ["Permission rules", "Auto mode"]);
    assert.equal(container.querySelector('[data-testid="auto-rules-allow"]'), null, "the rules tab is shown first");
    const auto = container.querySelector<HTMLElement>('[data-testid="settings-permissions-tab-auto"]')!;
    await act(async () => {
      auto.dispatchEvent(new testDom.window.MouseEvent("mousedown", { bubbles: true, button: 0, ctrlKey: false }));
      auto.focus();
    });
    assert.ok(container.querySelector('[data-testid="auto-rules-allow"]'), "the Auto mode tab shows the rules editor");
  } finally {
    await act(async () => root.unmount());
  }
});
