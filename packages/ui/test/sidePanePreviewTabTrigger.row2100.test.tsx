// Run with (from packages/ui): node --import tsx --experimental-test-module-mocks --test test/sidePanePreviewTabTrigger.row2100.test.tsx
// The real tab trigger draws a preview tab in italics and keeps it on double click or a click while active.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { DndContext } from "@dnd-kit/core";
import { SortableContext } from "@dnd-kit/sortable";
import { Tabs, TabsList } from "../src/components/ui/tabs.tsx";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.tsx";

// The review flag reads services and the tab store; it is not under test here.
mock.module(new URL("../src/review/ReviewFlagContext.tsx", import.meta.url), {
  namedExports: { FileTabReviewFlag: () => null, ReviewFlagContext: React.createContext(null) },
});
const { SortableSidePaneTabTrigger } = await import("../src/app-shell/SidePaneTabTrigger.tsx");

async function render(preview: boolean, isActive: boolean, kept: string[]) {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const tab = {
    id: "code:1", type: "code-viewer", title: "a.ts", preview, workspaceKey: "/w", sourceKey: "file:/w/a.ts",
    source: { type: "file", title: "a.ts", path: "/w/a.ts", workspacePath: "/w" },
  } as never;
  await act(async () =>
    root.render(
      <OrvletIntlProvider>
        <DndContext>
          <SortableContext items={["code:1"]}>
            <Tabs value={isActive ? "code:1" : "other"}>
              <TabsList>
                <SortableSidePaneTabTrigger
                  {...({
                    tab, title: "a.ts", closeTabLabel: "Close", closeTabMenuLabel: "Close tab",
                    closeOtherTabsLabel: "Close other tabs", closeAllTabsLabel: "Close all tabs", diffBadgeLabel: "diff",
                    isActive, onActivateTab: () => {}, onCloseTab: () => {}, onCloseOtherTabs: () => {},
                    onKeepTab: (id: string) => kept.push(id), onCloseAllTabs: () => {}, canCloseOtherTabs: false,
                  } as never)}
                />
              </TabsList>
            </Tabs>
          </SortableContext>
        </DndContext>
      </OrvletIntlProvider>,
    ),
  );
  return { container, root, trigger: container.querySelector<HTMLElement>('[role="tab"]')! };
}

test("a preview tab is italic and a double click keeps it", async () => {
  const kept: string[] = [];
  const { trigger, root } = await render(true, false, kept);
  assert.ok(trigger.hasAttribute("data-side-pane-tab-preview"));
  assert.match(trigger.className, /\bitalic\b/u);
  await act(async () => trigger.dispatchEvent(new testDom.window.MouseEvent("dblclick", { bubbles: true, cancelable: true })));
  assert.deepEqual(kept, ["code:1"]);
  await act(async () => root.unmount());
});

test("clicking the active preview keeps it; a normal tab is neither italic nor kept", async () => {
  const kept: string[] = [];
  const first = await render(true, true, kept);
  await act(async () => first.trigger.dispatchEvent(new testDom.window.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 })));
  assert.deepEqual(kept, ["code:1"]);
  await act(async () => first.root.unmount());
  const normal = await render(false, true, kept);
  assert.ok(!normal.trigger.hasAttribute("data-side-pane-tab-preview"));
  assert.doesNotMatch(normal.trigger.className, /\bitalic\b/u);
  await act(async () => normal.trigger.dispatchEvent(new testDom.window.MouseEvent("dblclick", { bubbles: true, cancelable: true })));
  assert.deepEqual(kept, ["code:1"]);
  await act(async () => normal.root.unmount());
});
