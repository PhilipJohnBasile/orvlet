// Synthetic DOM: the real ChatPromptEditor, SlashCommandPlugin and MentionPlugin (row 3096).
// Proves the task binding's announced commands appear under the agent's title, `$` names join the
// skill panel, selecting inserts plain draft text without sending, and a binding change clears them.
import { testDom } from "./domGlobals.js";
import { registerHooks } from "node:module";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IServiceAccessor } from "@orvlet/services";
import type { IPlatformService } from "@orvlet/shared";
import type { LexicalChatInputHandle } from "../src/LexicalChatInput.js";

Object.assign(globalThis, { React });
registerHooks({
  load(url, context, nextLoad) {
    if (/\.(png|jpe?g|gif|webp|svg|mp3|wav)(\?.*)?$/u.test(url)) {
      return {
        format: "module",
        source: `export default ${JSON.stringify(url)};`,
        shortCircuit: true,
      };
    }
    if (url.includes("@tanstack/react-virtual")) {
      // JSDOM has no layout; render every virtual row so the real panel's options are clickable.
      return {
        format: "module",
        shortCircuit: true,
        source: `
          export function useVirtualizer(options) {
            const count = options?.count ?? 0;
            const items = Array.from({ length: count }, (_, index) => ({
              index,
              key: index,
              start: index * 34,
              size: 34,
            }));
            return {
              getVirtualItems: () => items,
              getTotalSize: () => count * 34,
              scrollToIndex: () => undefined,
              measureElement: () => undefined,
            };
          }
        `,
      };
    }
    return nextLoad(url, context);
  },
});

async function waitFor(check: () => boolean, label: string, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
  }
}

function panel(): HTMLElement | null {
  return document.querySelector<HTMLElement>('[data-testid="prompt-suggestion-panel"]');
}

function option(id: string): HTMLElement | null {
  return document.querySelector<HTMLElement>(`[data-option-id="${id}"]`);
}

test("the bound agent's commands are grouped, insert as text, and clear on a binding change", async () => {
  const { ChatPromptEditor } = await import("../src/prompt-editor/ChatPromptEditor.js");
  const { ServiceProvider } = await import("../src/hooks/useServices.js");
  const { PlatformProvider } = await import("../src/hooks/usePlatform.js");
  const { TabStoreProvider } = await import("../src/store/TabStoreProvider.js");
  const { TooltipProvider } = await import("../src/components/ui/tooltip.js");
  const { OrvletIntlProvider } = await import("../src/i18n/IntlProvider.js");
  const path = "/synthetic/row3096";
  const services = {
    settingService: { get: async () => ({}), update: async () => ({}) },
    broadcastService: { send: async () => {}, onMessage: () => ({ dispose() {} }) },
    clientConfigService: { getSnapshot: async () => ({ pluginStoreOrder: null }) },
    orvletAgentService: {
      // The bound agent's skills must not wait for the local skill catalog.
      getSkillReferenceCatalog: () => new Promise(() => undefined),
      onAgentRuntimeRestarted: () => ({ dispose() {} }),
    },
    subagentsService: {
      list: async () => ({ agents: [], userAgents: [], pluginAgents: [], capability: {} }),
    },
    gitService: { getLocalBranches: async () => ({ branches: [] }) },
    skillsService: {},
  } as unknown as IServiceAccessor;

  // JSDOM has no layout; the virtual list needs a viewport to render its options.
  Object.defineProperty(testDom.window.HTMLElement.prototype, "clientHeight", {
    configurable: true,
    get() {
      return 400;
    },
  });
  const boundingRect = {
    width: 600,
    height: 400,
    top: 0,
    left: 0,
    bottom: 400,
    right: 600,
    x: 0,
    y: 0,
    toJSON() {
      return {};
    },
  } as DOMRect;
  testDom.window.Element.prototype.getBoundingClientRect = function getBoundingClientRect() {
    return boundingRect;
  };
  testDom.window.Range.prototype.getBoundingClientRect = function getBoundingClientRect() {
    return boundingRect;
  };
  Object.defineProperty(testDom.window.Text.prototype, "getBoundingClientRect", {
    configurable: true,
    value: () => boundingRect,
  });

  let submitted = 0;
  let localSideActions = 0;
  const inputApiRef: { current: LexicalChatInputHandle | null } = { current: null };
  const container = testDom.window.document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const alphaCatalog = {
    id: "row3096-alpha",
    title: "Row3096 alpha",
    bindingGeneration: 1,
    commands: [
      { name: "side", description: "External side command" },
      { name: "alpha-initial", description: "Inspect alpha initial", inputHint: "target" },
      { name: "$alpha-skill-initial", description: "Skill alpha initial" },
    ],
  };
  const render = (externalAgent: typeof alphaCatalog | undefined) =>
    act(async () =>
      root.render(
        <OrvletIntlProvider>
          <PlatformProvider platform={{} as IPlatformService}>
            <ServiceProvider services={services}>
              <TabStoreProvider>
                <TooltipProvider>
                  <ChatPromptEditor
                    workspacePath={path}
                    taskId="row3096-task"
                    submitLabel="Send"
                    placeholder="Message"
                    inputApiRef={inputApiRef}
                    showSlashButton
                    showMentionButton
                    enableMentionPanel
                    externalAgent={externalAgent}
                    appSlashCommands={[{ value: "side", description: "Local side action", run: () => { localSideActions += 1; } }]}
                    onSubmit={() => { submitted += 1; }}
                  />
                </TooltipProvider>
              </TabStoreProvider>
            </ServiceProvider>
          </PlatformProvider>
        </OrvletIntlProvider>,
      ),
    );

  try {
    await render(alphaCatalog);
    await waitFor(() => inputApiRef.current !== null, "the editor handle");
    await act(async () => inputApiRef.current!.setText("/side"));
    await waitFor(() => option("external-agent-command:row3096-alpha:side") !== null, "external side command");
    const sideRows = [...panel()!.querySelectorAll<HTMLElement>("[role=option]")].filter((row) =>
      row.textContent?.trim().startsWith("/side"));
    assert.equal(sideRows.length, 1, "external and local command names are deduplicated");
    await act(async () => {
      document.querySelector<HTMLElement>('[contenteditable="true"]')!.dispatchEvent(
        new testDom.window.KeyboardEvent("keydown", { key: "Enter", code: "Enter", bubbles: true, cancelable: true }),
      );
    });
    let insertedSide = "";
    await act(async () => { insertedSide = inputApiRef.current!.getText(); });
    assert.match(insertedSide.trim(), /^\/side(?:\s|$)/);
    assert.equal(localSideActions, 0, "keyboard selection never invokes the colliding local action");
    assert.equal(submitted, 0, "keyboard selection only inserts");
    await act(async () => inputApiRef.current!.setText("$alpha"));
    await waitFor(() => panel() !== null, "the skill panel");
    await waitFor(
      () => option("external-agent-skill:row3096-alpha:alpha-skill-initial") !== null,
      "the agent skill option",
    );
    const skillOption = option("external-agent-skill:row3096-alpha:alpha-skill-initial")!;
    assert.match(skillOption.textContent ?? "", /\$alpha-skill-initial/);
    await act(async () => {
      skillOption.dispatchEvent(
        new testDom.window.MouseEvent("mousedown", { bubbles: true, cancelable: true }),
      );
    });
    let insertedSkill = "";
    await act(async () => {
      insertedSkill = inputApiRef.current!.getText();
    });
    assert.match(insertedSkill, /\$alpha-skill-initial/);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });

    await act(async () => inputApiRef.current!.setText("/alpha"));
    await waitFor(
      () => option("external-agent-command:row3096-alpha:alpha-initial") !== null,
      "the agent slash option",
    );
    const slashPanel = panel()!;
    assert.match(slashPanel.textContent ?? "", /Row3096 alpha/);
    assert.equal(slashPanel.querySelectorAll('[data-option-id*="alpha-skill-initial"]').length, 0);
    await act(async () => {
      option("external-agent-command:row3096-alpha:alpha-initial")!.dispatchEvent(
        new testDom.window.MouseEvent("mousedown", { bubbles: true, cancelable: true }),
      );
    });
    let insertedCommand = "";
    await act(async () => {
      insertedCommand = inputApiRef.current!.getText();
    });
    assert.match(insertedCommand.trim(), /^\/alpha-initial(?:\s|$)/);
    assert.equal(panel(), null, "selection closes the panel");
    assert.equal(submitted, 0, "slash and skill selection never submit");

    // A replacement binding (same UI surface, new generation, no commands) clears the old list.
    await render({
      id: "row3096-alpha",
      title: "Row3096 alpha",
      bindingGeneration: 2,
      commands: [],
    });
    await act(async () => inputApiRef.current!.setText("/alpha"));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    assert.equal(option("external-agent-command:row3096-alpha:alpha-initial"), null);
    assert.equal((panel()?.textContent ?? "").match(/alpha-initial/u) ?? null, null);

    // A different agent's catalog never shows the old names.
    await render({
      id: "row3096-beta",
      title: "Row3096 beta",
      bindingGeneration: 1,
      commands: [{ name: "beta-initial", description: "Inspect beta initial" }],
    });
    await act(async () => inputApiRef.current!.setText("/beta"));
    await waitFor(
      () => option("external-agent-command:row3096-beta:beta-initial") !== null,
      "the beta agent option",
    );
    assert.equal(option("external-agent-command:row3096-alpha:alpha-initial"), null);
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});
