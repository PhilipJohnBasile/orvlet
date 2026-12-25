import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act, useLayoutEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { JSDOM } from "jsdom";
import {
  isSidePaneTabPopoutSupported,
  SidePanePopoutPortal,
  useSidePanePopouts,
} from "../src/app-shell/sidePanePopoutPortal.row1390.js";

test("ordinary DOM-backed pane tabs can pop out while embedded guest windows stay owner-bound", () => {
  for (const type of ["git", "terminal", "code-viewer", "treemapping", "whiteboard"] as const) {
    assert.equal(isSidePaneTabPopoutSupported(type), true, type);
  }

  assert.equal(isSidePaneTabPopoutSupported("browser"), false);
  assert.equal(isSidePaneTabPopoutSupported("browser-use"), false);
});

test("re-registering the source slot keeps the host in place", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  let rerender: (() => void) | null = null;
  const removedHosts: Node[] = [];
  const observer = new testDom.window.MutationObserver((records) => {
    for (const record of records) removedHosts.push(...Array.from(record.removedNodes));
  });

  // Same shape as AnimatedSidePanePanel: an inline ref callback, so React detaches and re-attaches
  // the slot ref on every render. A docked Browser tab's <webview> lives in this host, and moving
  // it would destroy the guest.
  function Harness() {
    const currentPopouts = useSidePanePopouts(true);
    const [renders, setRenders] = useState(0);
    rerender = () => setRenders((value) => value + 1);
    return React.createElement(
      React.Fragment,
      null,
      React.createElement("div", {
        id: "inline-source-slot",
        ref: (slot: HTMLDivElement | null) => currentPopouts.setSourceSlot("browser:tab", slot),
      }),
      React.createElement(
        SidePanePopoutPortal,
        { host: currentPopouts.getPortalHost("browser:tab") },
        React.createElement("output", { id: "render-count" }, String(renders)),
      ),
    );
  }

  try {
    await act(async () => root.render(React.createElement(Harness)));
    const slot = testDom.window.document.getElementById("inline-source-slot")!;
    const host = slot.firstElementChild;
    assert.ok(host, "the portal host is attached to its source slot");
    observer.observe(slot, { childList: true });
    for (let index = 0; index < 3; index += 1) {
      await act(async () => rerender!());
    }
    observer.takeRecords().forEach((record) => removedHosts.push(...Array.from(record.removedNodes)));
    assert.equal(testDom.window.document.querySelector("#render-count")?.textContent, "3");
    assert.equal(slot.firstElementChild, host, "the same host stays in the slot");
    assert.deepEqual(removedHosts, [], "re-rendering never detached the host");
  } finally {
    observer.disconnect();
    await act(async () => root.unmount());
  }
});

test("the pane keeps its mounted React subtree while its host moves out and docks back", async () => {
  const popupDoms: JSDOM[] = [];
  let openCount = 0;
  let focusCount = 0;
  const previousOpen = Object.getOwnPropertyDescriptor(testDom.window, "open");
  Object.defineProperty(testDom.window, "open", {
    configurable: true,
    value: () => {
      openCount += 1;
      const popupDom = new JSDOM("<!doctype html><html><head></head><body></body></html>", {
        url: "about:blank",
        pretendToBeVisual: true,
      });
      let popupClosed = false;
      const closePopup = popupDom.window.close.bind(popupDom.window);
      Object.defineProperty(popupDom.window, "closed", {
        configurable: true,
        get: () => popupClosed,
      });
      Object.defineProperty(popupDom.window, "close", {
        configurable: true,
        value: () => {
          popupClosed = true;
          closePopup();
        },
      });
      Object.defineProperty(popupDom.window, "focus", {
        configurable: true,
        value: () => {
          focusCount += 1;
        },
      });
      popupDoms.push(popupDom);
      return popupDom.window;
    },
  });

  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  let popouts: ReturnType<typeof useSidePanePopouts> | null = null;
  let paneButton: HTMLButtonElement | null = null;
  let initialHost: HTMLDivElement | null = null;
  let portalMountCount = 0;

  function Harness() {
    const currentPopouts = useSidePanePopouts(true);
    const sourceSlotRef = useRef<HTMLDivElement | null>(null);
    const [count, setCount] = useState(0);
    popouts = currentPopouts;
    const host = currentPopouts.getPortalHost("tab-1");
    initialHost ??= host;
    useLayoutEffect(() => {
      currentPopouts.setSourceSlot("tab-1", sourceSlotRef.current);
      return () => currentPopouts.setSourceSlot("tab-1", null);
    }, [currentPopouts.setSourceSlot]);

    return React.createElement(
      React.Fragment,
      null,
      React.createElement("div", { id: "source-slot", ref: sourceSlotRef }),
      React.createElement(
        SidePanePopoutPortal,
        { host },
        React.createElement(
          "div",
          null,
          React.createElement("output", { id: "count" }, String(count)),
          React.createElement(
            "button",
            {
              id: "pane-action",
              onClick: () => {
                portalMountCount += 1;
                setCount((value) => value + 1);
              },
            },
            "Update pane",
          ),
        ),
      ),
    );
  }

  try {
    await act(async () => root.render(React.createElement(Harness)));
    paneButton = testDom.window.document.querySelector<HTMLButtonElement>("#pane-action");
    assert.ok(paneButton);
    const hostBefore = initialHost;
    assert.ok(hostBefore);
    assert.equal(hostBefore.parentElement, testDom.window.document.getElementById("source-slot"));

    await act(async () => {
      paneButton!.click();
    });
    assert.equal(testDom.window.document.querySelector("#count")?.textContent, "1");

    await act(async () => {
      assert.equal(popouts!.open("tab-1", "Pane"), true);
    });
    const entry = popouts!.entries.get("tab-1");
    assert.ok(entry);
    assert.equal(openCount, 1);
    assert.equal(hostBefore.parentElement, entry.contentTarget);

    await act(async () => {
      assert.equal(popouts!.open("tab-1", "Pane"), true);
    });
    assert.equal(openCount, 1, "re-opening an existing pane focuses its current native window");
    assert.equal(focusCount, 2);

    let activePopup = popupDoms[0]!;
    paneButton = activePopup.window.document.querySelector<HTMLButtonElement>("#pane-action");
    assert.ok(paneButton);
    assert.equal(paneButton, initialHost.querySelector("#pane-action"));
    await act(async () => paneButton!.click());
    assert.equal(activePopup.window.document.querySelector("#count")?.textContent, "2");
    assert.equal(portalMountCount, 2);

    activePopup.window.close();
    await act(async () => new Promise((resolve) => setTimeout(resolve, 300)));
    assert.equal(
      popouts!.entries.has("tab-1"),
      false,
      "native close removes the presentation handle",
    );
    assert.equal(hostBefore.parentElement, testDom.window.document.getElementById("source-slot"));
    assert.equal(testDom.window.document.querySelector("#count")?.textContent, "2");
    assert.equal(portalMountCount, 2, "native close keeps the same pane subtree mounted");

    await act(async () => {
      assert.equal(popouts!.open("tab-1", "Pane"), true);
    });
    assert.equal(openCount, 2, "a closed pane can be opened again");
    activePopup = popupDoms[1]!;
    assert.equal(hostBefore.parentElement, popouts!.entries.get("tab-1")?.contentTarget);

    await act(async () => popouts!.dock("tab-1"));
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(hostBefore.parentElement, testDom.window.document.getElementById("source-slot"));
    paneButton = testDom.window.document.querySelector<HTMLButtonElement>("#pane-action");
    assert.equal(paneButton, hostBefore.querySelector("#pane-action"));
    assert.equal(testDom.window.document.querySelector("#count")?.textContent, "2");
    assert.equal(portalMountCount, 2, "moving between documents did not remount the pane subtree");
  } finally {
    await act(async () => root.unmount());
    for (const popupDom of popupDoms) popupDom.window.close();
    if (previousOpen) Object.defineProperty(testDom.window, "open", previousOpen);
    else Reflect.deleteProperty(testDom.window, "open");
  }
});
