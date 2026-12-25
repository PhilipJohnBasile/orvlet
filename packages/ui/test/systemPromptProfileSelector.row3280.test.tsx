import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test, { after } from "node:test";
import React, { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { SystemPromptProfileId } from "@orvlet/shared/system-prompt-profiles";
import { SystemPromptProfileSelector } from "../src/settings/SystemPromptProfileSelector.js";

after(() => testDom.window.close());

async function flush(fn?: () => void) {
  await act(async () => {
    fn?.();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function parseLeadingTokens(text: string): number {
  const match = /([\d,]+)\s+tok/u.exec(text);
  assert.ok(match, `expected token count in "${text}"`);
  return Number(match[1]!.replace(/,/gu, ""));
}

function parsePercent(text: string): number {
  const match = /\((\d+(?:\.\d+)?)%/u.exec(text);
  assert.ok(match, `expected percentage in "${text}"`);
  return Number(match[1]!);
}

test("SystemPromptProfileSelector switches tiers with zero native <select>, updates exact startup % badge, and applies recommendation", async () => {
  const changes: SystemPromptProfileId[] = [];
  function Harness() {
    const [profile, setProfile] = useState<SystemPromptProfileId>("frontier-full");
    return (
      <SystemPromptProfileSelector
        value={profile}
        onChange={(next) => {
          changes.push(next);
          setProfile(next);
        }}
        modelId="qwen3:8b"
        contextWindowTokens={8_192}
        localEndpoint={true}
        workspaceInstructions={"Follow AGENTS.md and keep all tests deterministic. ".repeat(10)}
      />
    );
  }

  const container = testDom.window.document.createElement("div");
  testDom.window.document.body.append(container);
  const root: Root = createRoot(container);
  await flush(() => {
    root.render(<Harness />);
  });

  const byTestId = <T extends HTMLElement = HTMLElement>(id: string): T => {
    const el = testDom.window.document.querySelector<T>(`[data-testid="${id}"]`);
    assert.ok(el, `missing data-testid=${id}`);
    return el;
  };

  try {
    // DESIGN.md: zero native <select> elements.
    assert.equal(container.querySelectorAll("select").length, 0);

    const fullBadge = byTestId("system-prompt-budget-badge").textContent ?? "";
    const fullTokens = parseLeadingTokens(fullBadge);
    const fullPct = parsePercent(fullBadge);
    assert.match(fullBadge, /8,192/);
    assert.match(byTestId("system-prompt-profile-recommendation").textContent ?? "", /Local minimal/u);

    // Switch to local-compact-mid via segmented control.
    await flush(() => byTestId<HTMLButtonElement>("system-prompt-profile-option-local-compact-mid").click());
    const midBadge = byTestId("system-prompt-budget-badge").textContent ?? "";
    const midTokens = parseLeadingTokens(midBadge);
    const midPct = parsePercent(midBadge);
    assert.ok(fullTokens > midTokens, `expected full (${fullTokens}) > mid (${midTokens})`);
    assert.ok(fullPct >= midPct);

    // Apply auto-recommended local-minimal tier via one-click button.
    await flush(() => byTestId<HTMLButtonElement>("system-prompt-profile-apply-recommended").click());
    const minBadge = byTestId("system-prompt-budget-badge").textContent ?? "";
    const minTokens = parseLeadingTokens(minBadge);
    const minPct = parsePercent(minBadge);
    assert.ok(midTokens > minTokens, `expected mid (${midTokens}) > minimal (${minTokens})`);
    assert.ok(midPct >= minPct);
    assert.deepEqual(changes, ["local-compact-mid", "local-minimal"]);
    assert.equal(
      testDom.window.document.querySelector('[data-testid="system-prompt-profile-apply-recommended"]'),
      null,
    );
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});
