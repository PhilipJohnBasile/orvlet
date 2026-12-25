// Row 421: run with
// pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/sidePaneDockRow421.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import React, { act, createElement, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { ResizableHandle, ResizablePanel } from "../src/components/ui/resizable.js";
import { TooltipProvider } from "../src/components/ui/tooltip.js";
import { WorkspaceBodyPanelGroup } from "../src/app-shell/workspaceBodyPanelGroup.js";
import {
  createCodePresentation,
  placeCodePresentationArea,
  revealCodePresentationChat,
  type CodePresentation,
} from "../src/app-shell/workspaceMainPanelPlacement.js";
import { WorkspaceSidePaneToggleButton } from "../src/WorkspaceSidePaneToggleButton.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";

const styles = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
const dockOrderRulesStart = styles.indexOf("/* Code is a full-width projection");
const dockOrderRulesEnd = styles.indexOf("@container side-pane-open-tab", dockOrderRulesStart);
assert.ok(dockOrderRulesStart >= 0 && dockOrderRulesEnd > dockOrderRulesStart);
const dockOrderStyles = document.createElement("style");
dockOrderStyles.textContent = styles.slice(dockOrderRulesStart, dockOrderRulesEnd);
document.head.append(dockOrderStyles);

Object.defineProperty(globalThis, "localStorage", {
  value: testDom.window.localStorage,
  configurable: true,
});

test("Code focus preserves the actual editor, chat draft and split widths across both docks", async () => {
  const container = document.getElementById("root")!;
  localStorage.clear();
  const root = createRoot(container);
  const render = (dock: "left" | "right", focusSidePane: boolean) => (
    <WorkspaceBodyPanelGroup
      dock={dock}
      focusSidePane={focusSidePane}
      sidePane={
        <>
          <ResizablePanel id="browser" defaultSize="48%" minSize="35%" maxSize="65%">
            <textarea aria-label="Editor fixture" defaultValue="Unsaved code" />
          </ResizablePanel>
          <ResizableHandle data-workspace-side-pane-resize-handle="true" />
        </>
      }
    >
      <ResizablePanel id="conversation-column" defaultSize="52%" minSize="35%">
        <textarea aria-label="Chat fixture" defaultValue="Unsent prompt" />
      </ResizablePanel>
    </WorkspaceBodyPanelGroup>
  );
  try {
    await act(async () => root.render(render("right", false)));
    const editor = container.querySelector<HTMLTextAreaElement>("[aria-label='Editor fixture']")!;
    const chat = container.querySelector<HTMLTextAreaElement>("[aria-label='Chat fixture']")!;
    const panel = container.querySelector<HTMLElement>("#conversation-column")!;
    const browser = container.querySelector<HTMLElement>("#browser")!;
    const split = [panel.style.flexGrow, browser.style.flexGrow];
    editor.value = "User's unsaved edit";
    chat.value = "User's unsent prompt";
    for (const dock of ["right", "left"] as const) {
      await act(async () => root.render(render(dock, true)));
      assert.equal(container.querySelector("[aria-label='Editor fixture']"), editor);
      assert.equal(container.querySelector("[aria-label='Chat fixture']"), chat);
      assert.equal(editor.value, "User's unsaved edit");
      assert.equal(chat.value, "User's unsent prompt");
      assert.equal(panel.hasAttribute("inert"), true);
      assert.equal(panel.getAttribute("aria-hidden"), "true");
      // Code alone keeps the conversation laid out, out of flow, invisible and inert (row 1609, specs/editor-workspace.md).
      assert.equal(getComputedStyle(panel).visibility, "hidden");
      assert.equal(getComputedStyle(panel).position, "absolute");
      assert.equal(
        getComputedStyle(container.querySelector("[data-workspace-side-pane-resize-handle]")!)
          .display,
        "none",
      );
      await act(async () => root.render(render(dock, false)));
      assert.equal(panel.hasAttribute("inert"), false);
      assert.equal(panel.hasAttribute("aria-hidden"), false);
      assert.notEqual(getComputedStyle(panel).display, "none");
      assert.notEqual(getComputedStyle(panel).visibility, "hidden");
      assert.equal(editor.value, "User's unsaved edit");
      assert.equal(chat.value, "User's unsent prompt");
    }
    await act(async () => root.render(render("right", false)));
    assert.deepEqual([panel.style.flexGrow, browser.style.flexGrow], split);

    // Entering a full-page destination (e.g. Work chat) immediately hides the side pane and spans conversation-column 100%.
    await act(async () =>
      root.render(
        <WorkspaceBodyPanelGroup
          dock="right"
          sidePaneVisible={false}
          fullPage
          sidePane={
            <>
              <ResizablePanel id="browser" defaultSize="48%" minSize="35%" maxSize="65%">
                <textarea aria-label="Editor fixture" defaultValue="Unsaved code" />
              </ResizablePanel>
              <ResizableHandle data-workspace-side-pane-resize-handle="true" />
            </>
          }
        >
          <ResizablePanel id="conversation-column" defaultSize="52%" minSize="35%">
            <textarea aria-label="Chat fixture" defaultValue="Unsent prompt" />
          </ResizablePanel>
        </WorkspaceBodyPanelGroup>,
      ),
    );
    const fullGroup = container.querySelector<HTMLElement>('[data-workspace-body-panel-group="true"]')!;
    assert.equal(fullGroup.getAttribute("data-workspace-full-page"), "true");
    assert.equal(getComputedStyle(container.querySelector<HTMLElement>("#browser")!).visibility, "hidden");
    assert.equal(getComputedStyle(container.querySelector<HTMLElement>("#browser")!).maxWidth, "0px");
  } finally {
    await act(async () => root.unmount());
    container.replaceChildren();
  }
});
Object.defineProperty(globalThis, "DOMRect", {
  value: testDom.window.DOMRect,
  configurable: true,
});
Object.defineProperty(testDom.window.HTMLElement.prototype, "offsetWidth", {
  configurable: true,
  get() {
    if (this.hasAttribute("data-panel")) return 500;
    if (this.hasAttribute("data-group")) return 1000;
    return 0;
  },
});

let guestConnected = 0;
let guestDisconnected = 0;
testDom.window.customElements.define(
  "row-421-browser-guest",
  class extends testDom.window.HTMLElement {
    connectedCallback() {
      guestConnected += 1;
    }
    disconnectedCallback() {
      guestDisconnected += 1;
    }
  },
);

test("revealing chat beside Code and moving either area retains drafts and the connected guest", async () => {
  const container = document.getElementById("root")!;
  localStorage.clear();
  guestConnected = 0;
  guestDisconnected = 0;
  const root = createRoot(container);
  const code = createCodePresentation("ssh:host-a/project", "task-a", "task-a");
  const render = (placement: CodePresentation) => (
    <WorkspaceBodyPanelGroup
      dock={placement.dock}
      focusSidePane={!placement.chatVisible}
      sidePane={
        <>
          <ResizablePanel id="browser" defaultSize="48%" minSize="35%" maxSize="65%">
            <textarea aria-label="Retained editor" defaultValue="file draft" />
            <row-421-browser-guest data-testid="area-placement-guest" />
          </ResizablePanel>
          <ResizableHandle data-workspace-side-pane-resize-handle="true" />
        </>
      }
    >
      <ResizablePanel id="conversation-column" defaultSize="52%" minSize="35%">
        <textarea aria-label="Retained composer" defaultValue="chat draft" />
      </ResizablePanel>
    </WorkspaceBodyPanelGroup>
  );
  try {
    await act(async () => root.render(render(code)));
    const editor = container.querySelector<HTMLTextAreaElement>('[aria-label="Retained editor"]')!;
    const chat = container.querySelector<HTMLTextAreaElement>('[aria-label="Retained composer"]')!;
    const guest = container.querySelector('[data-testid="area-placement-guest"]')!;
    const chatPanel = chat.closest<HTMLElement>("[data-panel]")!;
    const codePanel = editor.closest<HTMLElement>("[data-panel]")!;
    editor.value = "unsaved editor text";
    chat.value = "unsent composer text";
    // Code alone keeps the conversation laid out, out of flow, invisible and inert (row 1609, specs/editor-workspace.md).
    assert.equal(getComputedStyle(chatPanel).visibility, "hidden");
    const together = revealCodePresentationChat(code, code.workspaceKey)!;
    for (const placement of [
      together,
      placeCodePresentationArea(together, code.workspaceKey, "chat", "left")!,
      placeCodePresentationArea(together, code.workspaceKey, "code", "left")!,
    ]) {
      await act(async () => root.render(render(placement)));
      assert.equal(container.querySelector('[aria-label="Retained editor"]'), editor);
      assert.equal(container.querySelector('[aria-label="Retained composer"]'), chat);
      assert.equal(container.querySelector('[data-testid="area-placement-guest"]'), guest);
      assert.equal(guest.isConnected, true);
      assert.equal(guestConnected, 1);
      assert.equal(guestDisconnected, 0);
      assert.equal(editor.value, "unsaved editor text");
      assert.equal(chat.value, "unsent composer text");
      assert.notEqual(getComputedStyle(chatPanel).display, "none");
      assert.notEqual(getComputedStyle(chatPanel).visibility, "hidden");
      assert.equal(chatPanel.hasAttribute("inert"), false);
      assert.equal(chatPanel.hasAttribute("aria-hidden"), false);
      assert.equal(getComputedStyle(codePanel).order, placement.dock === "left" ? "0" : "2");
      assert.equal(getComputedStyle(chatPanel).order, placement.dock === "left" ? "2" : "0");
    }
  } finally {
    await act(async () => root.unmount());
    container.replaceChildren();
  }
});

test("the toggle icon opens and closes toward the selected dock side", () => {
  const markup = (dock: "left" | "right", isSidePaneOpen: boolean) =>
    renderToStaticMarkup(
      createElement(
        TooltipProvider,
        null,
        createElement(
          OrvletIntlProvider,
          null,
          createElement(WorkspaceSidePaneToggleButton, {
            dock,
            isSidePaneOpen,
            onToggleSidePane: () => {},
          }),
        ),
      ),
    );

  assert.match(markup("left", true), /lucide-panel-left-close/u);
  assert.match(markup("left", false), /lucide-panel-left-open/u);
  assert.match(markup("right", true), /lucide-panel-right-close/u);
  assert.match(markup("right", false), /lucide-panel-right-open/u);
});

test("changing dock sides restores each layout without disconnecting the browser guest", async () => {
  const container = document.getElementById("root")!;
  localStorage.clear();
  guestConnected = 0;
  guestDisconnected = 0;
  localStorage.setItem(
    "react-resizable-panels:workspace-body-layout:conversation-column:browser",
    JSON.stringify({ "conversation-column": 60, browser: 40 }),
  );
  localStorage.setItem(
    "react-resizable-panels:workspace-body-layout-docked-left:browser:conversation-column",
    JSON.stringify({ browser: 42, "conversation-column": 58 }),
  );
  let mounted = 0;
  let unmounted = 0;

  function BrowserGuest() {
    useEffect(() => {
      mounted += 1;
      return () => {
        unmounted += 1;
      };
    }, []);
    return (
      <row-421-browser-guest data-testid="row-421-browser-guest">
        <webview src="https://example.test/" />
      </row-421-browser-guest>
    );
  }

  const sidePane = (
    <>
      <ResizablePanel id="browser" defaultSize="48%" minSize="35%" maxSize="65%">
        <BrowserGuest />
      </ResizablePanel>
      <ResizableHandle data-workspace-side-pane-resize-handle="true" />
    </>
  );
  const conversation = (
    <ResizablePanel id="conversation-column" defaultSize="52%" minSize="35%">
      <main data-testid="row-421-conversation" />
    </ResizablePanel>
  );
  function App({ dock }: { dock: "left" | "right" }) {
    return (
      <WorkspaceBodyPanelGroup dock={dock} sidePane={sidePane}>
        {conversation}
      </WorkspaceBodyPanelGroup>
    );
  }

  const root = createRoot(container);
  const panelSize = (id: string) =>
    Number(container.querySelector<HTMLElement>(`[data-panel][id='${id}']`)?.style.flexGrow);
  try {
    await act(async () => root.render(<App dock="right" />));
    const originalGuest = container.querySelector(
      "row-421-browser-guest[data-testid='row-421-browser-guest']",
    );
    const originalGroup = container.querySelector("[data-group]");
    const originalBrowserPanel = container.querySelector("[data-panel][id='browser']");
    const originalResizeHandle = container.querySelector(
      "[data-workspace-side-pane-resize-handle]",
    );
    assert.ok(originalGuest);
    assert.ok(originalGroup);
    assert.ok(originalBrowserPanel);
    assert.ok(originalResizeHandle);
    assert.equal(originalGroup.id, "workspace-body-layout");
    assert.equal(originalGroup.getAttribute("data-side-pane-dock"), "right");
    assert.deepEqual(
      Array.from(container.querySelectorAll("[data-panel]"), (panel) => panel.id),
      ["browser", "conversation-column"],
    );
    assert.equal(panelSize("conversation-column"), 60);
    assert.equal(panelSize("browser"), 40);
    assert.equal(getComputedStyle(originalBrowserPanel).order, "2");
    assert.equal(
      getComputedStyle(container.querySelector("[data-workspace-side-pane-resize-handle]")!).order,
      "1",
    );
    assert.equal(
      getComputedStyle(container.querySelector("[data-panel][id='conversation-column']")!).order,
      "0",
    );
    assert.equal(guestConnected, 1);
    assert.equal(guestDisconnected, 0);
    assert.equal(mounted, 1);

    await act(async () => root.render(<App dock="left" />));
    assert.equal(container.querySelector("[data-group]"), originalGroup);
    assert.equal(originalGroup.id, "workspace-body-layout-docked-left");
    assert.equal(originalGroup.getAttribute("data-side-pane-dock"), "left");
    assert.equal(container.querySelector("[data-panel][id='browser']"), originalBrowserPanel);
    assert.equal(
      container.querySelector("[data-workspace-side-pane-resize-handle]"),
      originalResizeHandle,
    );
    assert.deepEqual(
      Array.from(container.querySelectorAll("[data-panel]"), (panel) => panel.id),
      ["browser", "conversation-column"],
    );
    assert.equal(panelSize("browser"), 42);
    assert.equal(panelSize("conversation-column"), 58);
    assert.equal(getComputedStyle(originalBrowserPanel).order, "0");
    assert.equal(
      getComputedStyle(container.querySelector("[data-workspace-side-pane-resize-handle]")!).order,
      "1",
    );
    assert.equal(
      getComputedStyle(container.querySelector("[data-panel][id='conversation-column']")!).order,
      "2",
    );
    assert.equal(
      container.querySelector("row-421-browser-guest[data-testid='row-421-browser-guest']"),
      originalGuest,
    );
    assert.equal(
      guestConnected,
      1,
      "the guest remains continuously connected while the pane moves",
    );
    assert.equal(guestDisconnected, 0, "docking never disconnects the Browser guest from the DOM");
    assert.equal(mounted, 1, "the embedded browser guest stays mounted while the pane moves");
    assert.equal(unmounted, 0, "docking does not detach the embedded browser guest");

    await act(async () => root.render(<App dock="right" />));
    assert.equal(container.querySelector("[data-group]"), originalGroup);
    assert.equal(originalGroup.id, "workspace-body-layout");
    assert.equal(originalGroup.getAttribute("data-side-pane-dock"), "right");
    assert.equal(panelSize("conversation-column"), 60);
    assert.equal(panelSize("browser"), 40);
    assert.equal(getComputedStyle(originalBrowserPanel).order, "2");
    assert.equal(
      container.querySelector("row-421-browser-guest[data-testid='row-421-browser-guest']"),
      originalGuest,
    );
    assert.equal(guestConnected, 1);
    assert.equal(guestDisconnected, 0);
    assert.equal(mounted, 1);
    assert.equal(unmounted, 0);
  } finally {
    await act(async () => root.unmount());
    container.replaceChildren();
  }
});
