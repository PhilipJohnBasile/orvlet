// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/keybindingsAndA11y.ws2e.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { SHORTCUT_COMMANDS } from "@orvlet/shared";
import {
  UNASSIGNED_SHORTCUT_COMMAND,
  createUnassignShortcutRule,
  isUnassignedShortcutCommand,
  parseShortcutRules,
  parseWhenExpression,
  resolveRuleCommand,
} from "@orvlet/shared/shortcut-rules";
import { readShortcutWhenContext } from "../src/shortcuts/whenContext.js";
import { shortcutGroupOf } from "../src/settings/shortcutGroups.js";
import { formatStatusFirstWindowTitle } from "../src/lib/windowTitle.js";
import {
  LiveTurnAnnouncer,
  formatTurnStepAnnouncement,
} from "../src/v4/LiveTurnAnnouncer.js";
import { ToolLayout } from "../src/ToolCallBlocks/ToolLayout.js";
import { ShortcutRulesEditor } from "../src/settings/ShortcutRulesEditor.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";

void testDom;

function mount(element: React.ReactElement) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(element);
  });
  return {
    container,
    rerender: (next: React.ReactElement) =>
      act(() => {
        root.render(next);
      }),
    unmount: () => {
      act(() => {
        root.unmount();
      });
      container.remove();
    },
  };
}

test("WS-2E keybindings: composerEmpty condition, explicit unassigned rule, and bindable task.regenerateTitle", () => {
  // task.regenerateTitle is registered with no colliding default and grouped under tasks
  const regenerate = SHORTCUT_COMMANDS.find((entry) => entry.id === "task.regenerateTitle");
  assert.ok(regenerate);
  assert.deepEqual(regenerate.defaultBindings, []);
  assert.equal(shortcutGroupOf("task.regenerateTitle"), "tasks");

  // composerEmpty when-expression parses and evaluates
  const when = parseWhenExpression("composerFocus && composerEmpty");
  assert.equal(when.ok, true);
  if (when.ok) {
    assert.equal(when.evaluate({ composerFocus: true, composerEmpty: true }), true);
    assert.equal(when.evaluate({ composerFocus: true, composerEmpty: false }), false);
  }

  // DOM reading of composerEmpty
  const composerHost = document.createElement("div");
  composerHost.setAttribute("data-testid", "v4-composer-input");
  const editable = document.createElement("div");
  editable.setAttribute("contenteditable", "true");
  composerHost.appendChild(editable);
  document.body.appendChild(composerHost);
  try {
    assert.equal(readShortcutWhenContext(editable, null, document).composerEmpty, true);
    editable.textContent = "Draft message";
    assert.equal(readShortcutWhenContext(editable, null, document).composerEmpty, false);
  } finally {
    composerHost.remove();
  }

  // Explicit unassigned override rule parses and resolves to "unassigned"
  const unassignRule = createUnassignShortcutRule("CmdOrCtrl+b", "composerFocus && composerEmpty");
  assert.equal(unassignRule.command, UNASSIGNED_SHORTCUT_COMMAND);
  const parsed = parseShortcutRules(
    JSON.stringify([
      unassignRule,
      { key: "CmdOrCtrl+Shift+r", command: "task.regenerateTitle" },
    ]),
  );
  assert.equal(parsed.issues.length, 0);
  assert.equal(parsed.rules.length, 2);
  const matchedUnassign = resolveRuleCommand(
    parsed.rules,
    (key) => key === "CmdOrCtrl+b",
    { composerFocus: true, composerEmpty: true },
  );
  assert.equal(matchedUnassign, "unassigned");
  assert.equal(isUnassignedShortcutCommand(matchedUnassign ?? ""), true);
});

test("WS-2E A11y: status-first window titles, LiveTurnAnnouncer polite region, and accessible ToolLayout output region", () => {
  // Status-first window titles
  assert.equal(
    formatStatusFirstWindowTitle({ status: "running", taskTitle: "Fix auth" }),
    "Running · Fix auth — Orvlet",
  );
  assert.equal(
    formatStatusFirstWindowTitle({ status: "approval", taskTitle: "Deploy prod" }),
    "Approval needed · Deploy prod — Orvlet",
  );
  assert.equal(
    formatStatusFirstWindowTitle({ status: "question", taskTitle: "Pick branch" }),
    "Input needed · Pick branch — Orvlet",
  );
  assert.equal(
    formatStatusFirstWindowTitle({ status: "failed", taskTitle: "Build" }),
    "Failed · Build — Orvlet",
  );
  assert.equal(
    formatStatusFirstWindowTitle({ status: "done", taskTitle: "Done task" }),
    "Done task — Orvlet",
  );

  // LiveTurnAnnouncer polite ARIA live region
  assert.equal(
    formatTurnStepAnnouncement({ kind: "tool_started", toolName: "bash", subject: "pnpm test" }),
    "Running bash: pnpm test.",
  );
  const announcerView = mount(
    <LiveTurnAnnouncer event={{ kind: "approval_needed", toolName: "shell" }} />,
  );
  try {
    const liveEl = announcerView.container.querySelector('[data-testid="v4-live-turn-announcer"]');
    assert.ok(liveEl);
    assert.equal(liveEl.getAttribute("role"), "status");
    assert.equal(liveEl.getAttribute("aria-live"), "polite");
    assert.equal(liveEl.textContent, "Approval needed for shell.");

    announcerView.rerender(<LiveTurnAnnouncer event={{ kind: "turn_completed", taskTitle: "Fix auth" }} />);
    assert.equal(liveEl.textContent, "Turn completed for Fix auth.");
  } finally {
    announcerView.unmount();
  }

  // ToolLayout expanded region carries role="region", aria-label, id, and trigger aria-controls
  const toolView = mount(
    <OrvletIntlProvider>
      <ToolLayout
        toolId="call_42"
        icon={<span />}
        kindLabel="Shell"
        primaryText="pnpm typecheck"
        title="Shell command"
        autoOpen
        content={<pre>0 errors</pre>}
      />
    </OrvletIntlProvider>,
  );
  try {
    const trigger = toolView.container.querySelector('[role="button"]');
    assert.ok(trigger);
    assert.equal(trigger.getAttribute("aria-expanded"), "true");
    const controlsId = trigger.getAttribute("aria-controls");
    assert.equal(controlsId, "tool-output-call_42");
    const region = toolView.container.querySelector(`#${controlsId}`);
    assert.ok(region);
    assert.equal(region.getAttribute("role"), "region");
    assert.equal(region.getAttribute("aria-label"), "Shell command");
    assert.match(region.textContent ?? "", /0 errors/u);
  } finally {
    toolView.unmount();
  }
});

test("WS-2E ShortcutRulesEditor: searchable action picker, composerEmpty chip, and Unassign default button", () => {
  let savedText = "";
  const view = mount(
    <ShortcutRulesEditor
      value=""
      onSave={(next) => {
        savedText = next;
      }}
    />,
  );
  const setVal = (el: HTMLInputElement, value: string) => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  };
  try {
    const searchInput = view.container.querySelector<HTMLInputElement>(
      '[data-testid="shortcut-rule-action-search"]',
    )!;
    const keyInput = view.container.querySelector<HTMLInputElement>(
      '[data-testid="shortcut-rule-key-input"]',
    )!;
    act(() => {
      setVal(searchInput, "regenerate");
    });
    const regenerateOption = view.container.querySelector<HTMLButtonElement>(
      '[data-testid="shortcut-rule-action-task.regenerateTitle"]',
    );
    assert.ok(regenerateOption, "searchable picker should surface task.regenerateTitle");

    act(() => {
      regenerateOption.click();
      setVal(keyInput, "CmdOrCtrl+Shift+r");
      view.container.querySelector<HTMLButtonElement>('[data-testid="shortcut-when-chip-composerEmpty"]')?.click();
    });
    act(() => {
      view.container.querySelector<HTMLButtonElement>('[data-testid="shortcut-rule-add"]')?.click();
    });
    act(() => {
      setVal(keyInput, "CmdOrCtrl+b");
    });
    act(() => {
      view.container.querySelector<HTMLButtonElement>('[data-testid="shortcut-rule-unassign-add"]')?.click();
    });
    act(() => {
      view.container.querySelector<HTMLButtonElement>('[data-testid="settings-shortcut-rules-save"]')?.click();
    });
    const parsed = parseShortcutRules(savedText);
    assert.equal(parsed.issues.length, 0);
    assert.deepEqual(
      parsed.rules.map((r) => ({ key: r.key, command: r.command, when: r.when })),
      [
        { key: "CmdOrCtrl+Shift+r", command: "task.regenerateTitle", when: "composerEmpty" },
        { key: "CmdOrCtrl+b", command: "unassigned", when: undefined },
      ],
    );
  } finally {
    view.unmount();
  }
});
