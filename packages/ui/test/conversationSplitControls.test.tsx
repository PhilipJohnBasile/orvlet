import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { ConversationHeader } from "../src/v4/ConversationHeader.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";

test("both visible split directions route to their exact pane owner without sending work", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const calls: string[] = [];
  try {
    await act(async () =>
      root.render(
        <OrvletIntlProvider>
          <ConversationHeader
            title="Example"
            onSplitRight={() => calls.push("right")}
            onSplitDown={() => calls.push("down")}
            onClosePane={() => calls.push("close")}
          />
        </OrvletIntlProvider>,
      ),
    );
    assert.deepEqual(calls, [], "rendering controls has no side effects");
    const controls = container.querySelector('[aria-label="Conversation pane controls"]')!;
    assert.ok(controls);
    assert.equal(
      controls.classList.contains("absolute"),
      false,
      "controls cannot cover the transcript",
    );
    for (const label of ["Split right", "Split down"]) {
      const button = [...controls.querySelectorAll("button")].find(
        (entry) => entry.textContent?.trim() === label,
      )!;
      assert.ok(button, `${label} is visibly labeled`);
      assert.equal(button.type, "button");
      button.focus();
      assert.equal(testDom.window.document.activeElement, button);
      await act(async () => button.click());
    }
    await act(async () =>
      (controls.querySelector('[data-testid="v4-split-close"]') as HTMLButtonElement).click(),
    );
    assert.deepEqual(calls, ["right", "down", "close"]);
  } finally {
    await act(async () => root.unmount());
  }
});

test("unavailable split directions disappear when owner capacity or authority changes", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const calls: string[] = [];
  try {
    await act(async () =>
      root.render(
        <OrvletIntlProvider>
          <ConversationHeader title="Example" onSplitRight={() => calls.push("right")} />
        </OrvletIntlProvider>,
      ),
    );
    assert.equal(container.querySelectorAll("button").length, 1);
    await act(async () =>
      root.render(
        <OrvletIntlProvider>
          <ConversationHeader title="Example" onClosePane={() => calls.push("close")} />
        </OrvletIntlProvider>,
      ),
    );
    assert.equal(container.querySelector('[data-testid="v4-split-open"]'), null);
    assert.equal(container.querySelector('[data-testid="v4-split-down"]'), null);
    await act(async () => (container.querySelector("button") as HTMLButtonElement).click());
    assert.deepEqual(calls, ["close"]);
    await act(async () =>
      root.render(
        <OrvletIntlProvider>
          <ConversationHeader title="Example" />
        </OrvletIntlProvider>,
      ),
    );
    assert.equal(container.querySelector("button"), null);
    assert.equal(container.querySelector('[aria-label="Conversation pane controls"]'), null);
  } finally {
    await act(async () => root.unmount());
  }
});

test("split-down width choice and bottom-pane toggle route to their exact callbacks", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const calls: string[] = [];
  try {
    await act(async () =>
      root.render(
        <OrvletIntlProvider>
          <ConversationHeader
            title="Example"
            onSplitDown={() => calls.push("down-local")}
            onSplitDownFullWidth={() => calls.push("down-full")}
            bottomSpan="local"
            onToggleBottomSpan={() => calls.push("toggle")}
          />
        </OrvletIntlProvider>,
      ),
    );
    const full = container.querySelector('[data-testid="v4-split-down-full"]') as HTMLButtonElement;
    assert.ok(full, "full-width split choice is visible");
    assert.match(full.textContent ?? "", /full width/i);
    const toggle = container.querySelector(
      '[data-testid="v4-split-span-toggle"]',
    ) as HTMLButtonElement;
    assert.ok(toggle);
    assert.equal(toggle.getAttribute("aria-pressed"), "false");
    assert.equal(toggle.getAttribute("data-bottom-span"), "local");
    await act(async () => full.click());
    await act(async () => toggle.click());
    await act(async () =>
      root.render(
        <OrvletIntlProvider>
          <ConversationHeader
            title="Example"
            bottomSpan="full"
            onToggleBottomSpan={() => calls.push("toggle-back")}
          />
        </OrvletIntlProvider>,
      ),
    );
    const pressed = container.querySelector(
      '[data-testid="v4-split-span-toggle"]',
    ) as HTMLButtonElement;
    assert.equal(pressed.getAttribute("aria-pressed"), "true");
    await act(async () => pressed.click());
    assert.deepEqual(calls, ["down-full", "toggle", "toggle-back"]);
  } finally {
    await act(async () => root.unmount());
  }
});

test("ConversationHeader renders the AI chip with capability summary and degradation policies for built-in and external AIs (row 3224)", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <OrvletIntlProvider>
          <ConversationHeader
            title="Built-in local task"
            aiChip={{
              label: "Apple Foundation Models · apple-foundation-model",
              capabilitiesSummary: ["Resumes its session", "Tools", "Plans", "Model choice", "8K window"],
              limits: [
                { capability: "turn.images", text: "Images are refused before sending." },
                { capability: "streaming.reasoning", text: "No reasoning trace; the AI answers directly." },
              ],
            }}
          />
        </OrvletIntlProvider>,
      ),
    );
    const builtInChip = container.querySelector('[data-testid="v4-pane-ai-chip"]') as HTMLElement;
    assert.ok(builtInChip, "built-in task renders v4-pane-ai-chip");
    assert.equal(builtInChip.textContent?.trim(), "Apple Foundation Models · apple-foundation-model");
    const monoModelId = builtInChip.querySelector(".font-mono");
    assert.equal(monoModelId?.textContent, "apple-foundation-model", "technical model id uses font-mono");
    assert.match(builtInChip.getAttribute("title") ?? "", /Can: Resumes its session · Tools · Plans · Model choice · 8K window/);
    assert.match(builtInChip.getAttribute("title") ?? "", /No reasoning trace; the AI answers directly\./);

    await act(async () =>
      root.render(
        <OrvletIntlProvider>
          <ConversationHeader
            title="External agent task"
            externalAgent={{ id: "fake", title: "Fake Agent" }}
            aiCapabilitiesSummary={["Resumes its session", "Asks for approval", "Plans"]}
            aiLimits={[{ capability: "tools.orvletMcp", text: "Orvlet's connectors are not offered to this AI." }]}
          />
        </OrvletIntlProvider>,
      ),
    );
    const externalChip = container.querySelector('[data-testid="v4-pane-external-agent"]') as HTMLElement;
    assert.ok(externalChip, "external agent task renders v4-pane-external-agent");
    assert.equal(externalChip.getAttribute("data-ai-chip"), "true");
    assert.match(externalChip.getAttribute("title") ?? "", /Can: Resumes its session · Asks for approval · Plans/);
    assert.match(externalChip.getAttribute("title") ?? "", /Orvlet's connectors are not offered to this AI\./);
  } finally {
    await act(async () => root.unmount());
  }
});
