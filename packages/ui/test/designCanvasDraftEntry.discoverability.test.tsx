// specs/design-mode.md "Design entry in the composer" and specs/design-canvas.md "Opening": in a draft the composer
// Design button is shown disabled with its reason; in a task it seeds /design; the palette lists Open design
// canvas only while a task is open; /design describes motion, movies and audio. The side-pane card is covered by
// designCanvasSidePaneEntryRow760.test.tsx. Run:
// pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/designCanvasDraftEntry.discoverability.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { ArtifactOpenerProvider } from "@/artifacts/ArtifactOpenerContext.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { TooltipProvider } from "../src/components/ui/tooltip.js";
import { V4ComposerDesignEntry } from "../src/v4/composer/V4ComposerDesignEntry.js";
import { createQuickPickCommands } from "../src/quickpick/quickPickCommands.js";

async function mountEntry(t: TestContext, sessionId: string | null, onSeed: () => void, remoteSessionId?: string) {
  const container = testDom.window.document.createElement("div");
  testDom.window.document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () =>
    root.render(
      <OrvletIntlProvider>
        <ArtifactOpenerProvider
          available
          taskId={sessionId}
          workspacePath="/work/a"
          {...(remoteSessionId ? { remoteSessionId } : {})}
          onOpen={() => {}}
        >
          <TooltipProvider>
            <V4ComposerDesignEntry sessionId={sessionId} onSeed={onSeed} />
          </TooltipProvider>
        </ArtifactOpenerProvider>
      </OrvletIntlProvider>,
    ),
  );
  t.after(async () => {
    await act(async () => root.unmount());
    container.remove();
  });
  return container;
}

test("a draft shows the Design button disabled with its reason and seeds nothing", async (t) => {
  let seeds = 0;
  const container = await mountEntry(t, null, () => seeds++);
  const button = container.querySelector<HTMLButtonElement>('[data-testid="v4-composer-design-entry"]');
  assert.ok(button, "the Design button renders in a draft");
  assert.equal(button.disabled, true);
  assert.equal(button.dataset.designEntryDraft, "true");
  assert.match(button.title, /Design starts in a task/u);
  await act(async () => button.click());
  assert.equal(seeds, 0);
});

test("an open task's Design button seeds /design", async (t) => {
  let seeds = 0;
  const container = await mountEntry(t, "task-1", () => seeds++);
  const button = container.querySelector<HTMLButtonElement>('[data-testid="v4-composer-design-entry"]');
  assert.ok(button);
  assert.equal(button.disabled, false);
  await act(async () => button.click());
  assert.equal(seeds, 1);
});

test("a remote task shows no Design button", async (t) => {
  const container = await mountEntry(t, "task-1", () => {}, "remote-1");
  assert.ok(container.querySelector('[data-testid="v4-composer-design-entry"]') === null);
});

test("the palette lists Open design canvas while a task is open", () => {
  const noop = () => {};
  let opened = 0;
  const options = (openDesignCanvas: (() => void) | null) => ({
    allowOpenWorkspace: true,
    isSidebarVisible: true,
    themeTarget: "dark" as const,
    shortcuts: { newTask: "", openWorkspace: "", toggleSidebar: "", toggleTerminal: "" },
    handlers: {
      createTask: noop, openWorkspace: noop, openSettings: noop, openSkillsSettings: noop, openMcpSettings: noop,
      switchTheme: noop, openFeedback: noop, exportLogs: noop, openProductDocs: noop, toggleSidebar: noop,
      toggleTerminal: noop, togglePreview: noop, openTerminalTab: noop, openBrowserTab: noop, openReviewTab: noop,
      openDesignCanvas,
    },
  });
  const command = createQuickPickCommands(options(() => opened++)).find((item) => item.id === "open-design-canvas");
  assert.ok(command);
  assert.equal(command.titleId, "quickPick.command.openDesignCanvas");
  void command.run();
  assert.equal(opened, 1);
  assert.equal(createQuickPickCommands(options(null)).some((item) => item.id === "open-design-canvas"), false);
});
