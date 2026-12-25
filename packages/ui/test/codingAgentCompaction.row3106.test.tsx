// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/codingAgentCompaction.row3106.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type {
  ExternalAgentCompactionSettings,
  ExternalAgentListItem,
} from "@orvlet/shared/external-agents";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { AgentRow } from "../src/settings/CodingAgentRow.js";

void testDom;

const CLAUDE_NOT_INSTALLED: ExternalAgentListItem = {
  id: "claude-code",
  title: "Claude Code",
  source: "builtIn",
  installed: false,
  installHint: "Install Claude Code.",
  env: [],
};

test("Claude catalog settings are available before the binary is installed", async () => {
  const saved: ExternalAgentCompactionSettings[] = [];
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  act(() =>
    root.render(
      <OrvletIntlProvider>
        <AgentRow
          agent={CLAUDE_NOT_INSTALLED}
          busy={false}
          onCompactionSettings={async (settings) => {
            saved.push(settings);
          }}
        />
      </OrvletIntlProvider>,
    ),
  );
  try {
    assert.ok(host.querySelector('[data-testid="settings-coding-agent-compaction-claude-code"]'));
    assert.match(host.textContent ?? "", /Allowed range: 100,000-1,000,000 tokens/u);
    assert.match(host.textContent ?? "", /Leave blank for Claude's default/u);
    assert.match(host.textContent ?? "", /new tasks only/u);
    assert.match(host.textContent ?? "", /Orvlet cannot observe Claude's remote prompt cache/u);

    const idleMode = host.querySelector<HTMLButtonElement>(
      '[data-testid="settings-coding-agent-idle-compaction-claude-code"]',
    )!;
    testDom.window.HTMLElement.prototype.scrollIntoView = () => {};
    await act(async () =>
      idleMode.dispatchEvent(new testDom.window.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })),
    );
    const neverOption = [...testDom.window.document.querySelectorAll<HTMLElement>('[role="option"]')].find(
      (option) => option.textContent?.trim() === "Never",
    )!;
    await act(async () => {
      neverOption.dispatchEvent(new testDom.window.MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });
    assert.deepEqual(saved, [{ idleCompactionMode: "never" }]);
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});
