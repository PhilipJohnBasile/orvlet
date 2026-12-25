import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { JSDOM } from "jsdom";
import {
  SidePanePopoutChrome,
  SidePanePopoutChromePortal,
  SidePanePopoutPortal,
  useSidePanePopouts,
} from "../src/app-shell/sidePanePopoutPortal.row1390.js";

// Mounted renderer tests use disposable documents as native window ports. They do not establish
// Electron popup creation, Chromium close ordering or actual terminal/diff/file service behavior.
function windowPorts() {
  const saved = new Map(
    ["open", "setInterval", "clearInterval"].map((key) => [
      key,
      Object.getOwnPropertyDescriptor(testDom.window, key)!,
    ]),
  );
  const polls = new Set<() => void>();
  const popups: Array<{ dom: JSDOM; closeCount: number; focusCount: number; closed: boolean; closeDocument: () => void; beforeUnloadCallbacks: Array<() => void> }> = [];
  let mode: "normal" | "blocked" | "throws" | "inaccessible" = "normal";
  let attempts = 0;
  let onOpen: (() => void) | undefined;
  let onBeforeDocumentDestroy: ((document: Document) => void) | undefined;
  Object.defineProperty(testDom.window, "open", {
    configurable: true,
    value: () => {
      attempts += 1;
      if (mode === "blocked") return null;
      if (mode === "throws") throw new Error("Window creation refused");
      const popup = {
        dom: new JSDOM("<!doctype html><html><head></head><body></body></html>", {
          // A real about:blank child inherits the opener origin. JSDOM otherwise gives it an
          // opaque origin whose storage getters throw when React inspects the window.
          url: "http://localhost/popout-port",
          pretendToBeVisual: true,
        }),
        closeCount: 0,
        focusCount: 0,
        closed: false,
        beforeUnloadCallbacks: [] as Array<() => void>,
        closeDocument: () => {},
      };
      const nativeWindow = popup.dom.window;
      const addNativeListener = nativeWindow.addEventListener.bind(nativeWindow);
      Object.defineProperty(nativeWindow, "addEventListener", {
        configurable: true,
        value: (type: string, listener: EventListener, options?: boolean | AddEventListenerOptions) => {
          if (type === "beforeunload") popup.beforeUnloadCallbacks.push(listener as unknown as () => void);
          addNativeListener(type, listener, options);
        },
      });
      popup.closeDocument = nativeWindow.close.bind(nativeWindow);
      Object.defineProperties(nativeWindow, {
        closed: { configurable: true, get: () => popup.closed },
        close: {
          configurable: true,
          value: () => {
            popup.closeCount += 1;
            nativeWindow.dispatchEvent(new nativeWindow.Event("beforeunload"));
            onBeforeDocumentDestroy?.(nativeWindow.document);
            popup.closed = true;
          },
        },
        focus: { configurable: true, value: () => { popup.focusCount += 1; } },
      });
      popups.push(popup);
      if (mode === "inaccessible") {
        return {
          get document() { throw new Error("Document unavailable"); },
          get closed() { return popup.closed; },
          close: () => nativeWindow.close(),
        };
      }
      onOpen?.();
      return nativeWindow;
    },
  });
  Object.defineProperty(testDom.window, "setInterval", {
    configurable: true,
    value: (callback: () => void) => { polls.add(callback); return callback; },
  });
  Object.defineProperty(testDom.window, "clearInterval", {
    configurable: true,
    value: (callback: () => void) => { polls.delete(callback); },
  });
  return {
    popups,
    get attempts() { return attempts; },
    get pollCount() { return polls.size; },
    mode: (value: typeof mode) => { mode = value; },
    onOpen: (callback?: () => void) => { onOpen = callback; },
    onBeforeDocumentDestroy: (callback?: (document: Document) => void) => { onBeforeDocumentDestroy = callback; },
    poll: () => { for (const poll of polls) poll(); },
    dispose: () => {
      for (const [name, descriptor] of saved) Object.defineProperty(testDom.window, name, descriptor);
      for (const popup of popups) popup.closeDocument();
    },
  };
}

async function mountedOwner(ids: readonly string[] = ["pane-a"], strict = false) {
  const root = createRoot(testDom.window.document.getElementById("root")!);
  let owner: ReturnType<typeof useSidePanePopouts>;
  const mounts: string[] = [];
  const releases: string[] = [];
  const requests: string[] = [];
  let currentIds = ids;
  function Pane({ id }: { id: string }) {
    const [count, setCount] = useState(0);
    useEffect(() => {
      mounts.push(id);
      return () => { releases.push(id); };
    }, [id]);
    return <button data-pane={id} onClick={() => {
      requests.push(id);
      setCount((value) => value + 1);
    }}>{count}</button>;
  }
  function Owner() {
    owner = useSidePanePopouts(true);
    useEffect(() => owner.retainTabIds(new Set(currentIds)), [currentIds, owner.retainTabIds]);
    return <>{currentIds.map((id) => <React.Fragment key={id}>
      <div data-slot={id} ref={(slot) => owner.setSourceSlot(id, slot)} />
      <SidePanePopoutPortal host={owner.getPortalHost(id)}><Pane id={id} /></SidePanePopoutPortal>
      <SidePanePopoutChromePortal entry={owner.get(id)}>
        <SidePanePopoutChrome title={id} dockLabel="Dock back" onDock={() => owner.dock(id)} />
      </SidePanePopoutChromePortal>
    </React.Fragment>)}</>;
  }
  const render = () => root.render(strict ? <React.StrictMode><Owner /></React.StrictMode> : <Owner />);
  await act(async () => render());
  let unmounted = false;
  return {
    get owner() { return owner!; },
    mounts, releases, requests,
    retain: async (nextIds: readonly string[]) => {
      currentIds = nextIds;
      await act(async () => render());
    },
    slot: (id = "pane-a") => testDom.window.document.querySelector<HTMLElement>(`[data-slot="${id}"]`)!,
    button: (id = "pane-a") => owner!.getPortalHost(id).querySelector<HTMLButtonElement>("button")!,
    unmount: async () => {
      if (unmounted) return;
      unmounted = true;
      await act(async () => root.unmount());
      await new Promise((resolve) => setTimeout(resolve, 0));
    },
  };
}

async function runOpen(open: (id: string, title: string) => boolean, id: string, title: string) {
  let opened = false;
  await act(async () => { opened = open(id, title); });
  return opened;
}

test("a mounted owner refuses a pop-out without a connected source slot", async () => {
  const ports = windowPorts();
  const mounted = await mountedOwner();
  try {
    assert.equal(await runOpen(mounted.owner.open, "unknown-pane", "Missing pane"), false);
    const disconnected = testDom.window.document.createElement("div");
    mounted.owner.setSourceSlot("detached-pane", disconnected);
    assert.equal(await runOpen(mounted.owner.open, "detached-pane", "Detached pane"), false);
    assert.equal(ports.attempts, 0, "stale or missing hosts never request a native child");
  } finally {
    await mounted.unmount();
    ports.dispose();
  }
});

test("tab removal revokes stale admission and closes only that tab's child", async () => {
  const ports = windowPorts();
  const mounted = await mountedOwner(["pane-a", "pane-b"]);
  try {
    await act(async () => {
      assert.equal(mounted.owner.open("pane-a", "A"), true);
      assert.equal(mounted.owner.open("pane-b", "B"), true);
    });
    const staleOpen = mounted.owner.open;
    await mounted.retain(["pane-b"]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(ports.popups[0]!.closeCount, 1);
    assert.equal(ports.popups[1]!.closed, false);
    // This models the obsolete menu callback retained from the removed tab.
    assert.equal(await runOpen(staleOpen, "pane-a", "Removed A"), false);
    assert.equal(ports.attempts, 2);
    assert.ok(mounted.owner.get("pane-b"));
  } finally {
    await mounted.unmount();
    ports.dispose();
  }
});

test("owner disposal closes its children, releases each subtree once and refuses stale callbacks", async () => {
  const ports = windowPorts();
  const mounted = await mountedOwner(["pane-a", "pane-b"]);
  try {
    await act(async () => {
      mounted.owner.open("pane-a", "A");
      mounted.owner.open("pane-b", "B");
    });
    const staleOpen = mounted.owner.open;
    const staleDock = mounted.owner.dock;
    const staleSlot = mounted.owner.setSourceSlot;
    await mounted.unmount();
    assert.deepEqual(mounted.releases.sort(), ["pane-a", "pane-b"]);
    assert.deepEqual(ports.popups.map((popup) => popup.closeCount), [1, 1]);
    assert.equal(ports.pollCount, 0);
    const obsoleteSlot = testDom.window.document.createElement("div");
    testDom.window.document.body.append(obsoleteSlot);
    staleSlot("pane-a", obsoleteSlot);
    assert.equal(staleOpen("pane-a", "Disposed A"), false);
    obsoleteSlot.remove();
    staleDock("pane-a");
    ports.poll();
    assert.equal(ports.attempts, 2);
    assert.deepEqual(ports.popups.map((popup) => popup.closeCount), [1, 1]);
  } finally {
    await mounted.unmount();
    ports.dispose();
  }
});

test("normal pop-out actions and Dock back preserve the mounted pane and its command owner", async () => {
  const ports = windowPorts();
  const mounted = await mountedOwner();
  try {
    const button = mounted.button();
    const host = mounted.owner.getPortalHost("pane-a");
    await act(async () => button.click());
    assert.equal(await runOpen(mounted.owner.open, "pane-a", "Preview"), true);
    assert.equal(ports.popups[0]!.dom.window.document.querySelector("[data-pane]"), button);
    await act(async () => button.click());
    mounted.owner.updateTitle("pane-a", "Updated preview");
    assert.equal(ports.popups[0]!.dom.window.document.title, "Updated preview");
    const dock = ports.popups[0]!.dom.window.document.querySelector<HTMLButtonElement>("header button")!;
    assert.ok(dock);
    await act(async () => dock.click());
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(host.parentElement, mounted.slot());
    assert.equal(mounted.button(), button);
    assert.equal(button.textContent, "2");
    assert.deepEqual(mounted.mounts, ["pane-a"]);
    assert.deepEqual(mounted.releases, []);
    assert.deepEqual(mounted.requests, ["pane-a", "pane-a"]);
    assert.equal(ports.popups[0]!.closeCount, 1);
  } finally {
    await mounted.unmount();
    ports.dispose();
  }
});

test("native close polling restores the same pane and cannot retire a replacement child", async () => {
  const ports = windowPorts();
  const mounted = await mountedOwner();
  try {
    const button = mounted.button();
    await act(async () => mounted.owner.open("pane-a", "Terminal", "terminal"));
    ports.popups[0]!.dom.window.close();
    await act(async () => ports.poll());
    assert.equal(mounted.owner.get("pane-a"), undefined);
    assert.equal(mounted.button(), button);
    assert.equal(button.parentElement?.parentElement, mounted.slot());
    await act(async () => mounted.owner.open("pane-a", "Terminal", "terminal"));
    ports.popups[1]!.dom.window.close();
    // Reopen before the old native close has been polled.
    assert.equal(await runOpen(mounted.owner.open, "pane-a", "Terminal"), true);
    await act(async () => ports.poll());
    assert.equal(mounted.owner.get("pane-a")?.popup, ports.popups[2]!.dom.window);
    assert.equal(ports.popups[2]!.dom.window.document.querySelector("[data-pane]"), button);
    assert.deepEqual(mounted.mounts, ["pane-a"]);
    assert.deepEqual(mounted.releases, []);
  } finally {
    await mounted.unmount();
    ports.dispose();
  }
});

test("blocked creation and inaccessible child documents preserve the source pane", async () => {
  const ports = windowPorts();
  const mounted = await mountedOwner();
  try {
    const button = mounted.button();
    const host = mounted.owner.getPortalHost("pane-a");
    await act(async () => button.click());
    for (const mode of ["blocked", "throws", "inaccessible"] as const) {
      ports.mode(mode);
      assert.equal(await runOpen(mounted.owner.open, "pane-a", "Files"), false);
      assert.equal(host.parentElement, mounted.slot());
      assert.equal(mounted.owner.get("pane-a"), undefined);
      assert.equal(mounted.button(), button);
      assert.equal(button.textContent, "1");
    }
    assert.equal(ports.popups[0]!.closeCount, 1, "partially created child is closed");
    ports.mode("normal");
    assert.equal(await runOpen(mounted.owner.open, "pane-a", "Files"), true);
    assert.equal(ports.popups[1]!.dom.window.document.querySelector("[data-pane]"), button);
  } finally {
    await mounted.unmount();
    ports.dispose();
  }
});


test("reentrant source revocation or replacement closes the unaccepted child before retry", async () => {
  const ports = windowPorts();
  const mounted = await mountedOwner();
  const replacement = testDom.window.document.createElement("div");
  testDom.window.document.body.append(replacement);
  try {
    const source = mounted.slot();
    ports.onOpen(() => mounted.owner.setSourceSlot("pane-a", null));
    assert.equal(await runOpen(mounted.owner.open, "pane-a", "Revoked"), false);
    assert.equal(mounted.owner.get("pane-a"), undefined);
    assert.equal(ports.popups[0]!.closeCount, 1);
    mounted.owner.setSourceSlot("pane-a", source);
    ports.onOpen(() => mounted.owner.setSourceSlot("pane-a", replacement));
    assert.equal(await runOpen(mounted.owner.open, "pane-a", "Replaced"), false);
    assert.equal(mounted.owner.get("pane-a"), undefined);
    assert.equal(ports.popups[1]!.closeCount, 1);
    ports.onOpen();
    mounted.owner.setSourceSlot("pane-a", source);
    assert.equal(await runOpen(mounted.owner.open, "pane-a", "Current"), true);
    assert.equal(mounted.owner.get("pane-a")?.popup, ports.popups[2]!.dom.window);
  } finally {
    await mounted.unmount();
    replacement.remove();
    ports.dispose();
  }
});

test("Strict Mode effect replay restores admission for the current mounted owner", async () => {
  const ports = windowPorts();
  const mounted = await mountedOwner(["pane-a"], true);
  try {
    assert.equal(ports.pollCount, 1);
    assert.equal(await runOpen(mounted.owner.open, "pane-a", "Current owner"), true);
    await act(async () => mounted.owner.dock("pane-a"));
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(ports.popups[0]!.closeCount, 1);
    assert.equal(mounted.owner.get("pane-a"), undefined);
    assert.equal(mounted.button().parentElement?.parentElement, mounted.slot());
    await mounted.unmount();
    assert.equal(ports.pollCount, 0);
    assert.equal(mounted.mounts.length, mounted.releases.length);
  } finally {
    await mounted.unmount();
    ports.dispose();
  }
});

test("pop-out does not inherit the source context-menu body pointer lock", async () => {
  const sourceBody = testDom.window.document.body;
  const originalStyle = sourceBody.style.cssText;
  const ports = windowPorts();
  const mounted = await mountedOwner();
  try {
    sourceBody.style.setProperty("pointer-events", "none");
    sourceBody.style.setProperty("--popout-fixture-token", "17px");
    sourceBody.style.backgroundColor = "rgb(12, 34, 56)";
    assert.equal(await runOpen(mounted.owner.open, "pane-a", "Preview"), true);
    const childBody = ports.popups[0]!.dom.window.document.body;
    assert.equal(childBody.style.getPropertyValue("pointer-events"), "");
    assert.equal(sourceBody.style.pointerEvents, "none", "source menu retains its own lock");
    assert.equal(childBody.style.getPropertyValue("--popout-fixture-token"), "17px");
    assert.equal(childBody.style.backgroundColor, "rgb(12, 34, 56)");
    sourceBody.style.removeProperty("pointer-events");
    assert.equal(childBody.style.getPropertyValue("pointer-events"), "", "child needs no source cleanup");
    assert.equal(mounted.mounts.length, 1);
    assert.equal(mounted.releases.length, 0);
  } finally {
    sourceBody.style.cssText = originalStyle;
    await mounted.unmount();
    ports.dispose();
  }
});

test("pop-out preserves an unlocked source body pointer value and appearance", async () => {
  const sourceBody = testDom.window.document.body;
  const originalStyle = sourceBody.style.cssText;
  const ports = windowPorts();
  const mounted = await mountedOwner();
  try {
    sourceBody.style.pointerEvents = "auto";
    sourceBody.style.setProperty("--popout-fixture-token", "23px");
    assert.equal(await runOpen(mounted.owner.open, "pane-a", "Preview"), true);
    const childBody = ports.popups[0]!.dom.window.document.body;
    assert.equal(childBody.style.pointerEvents, "auto");
    assert.equal(sourceBody.style.pointerEvents, "auto");
    assert.equal(childBody.style.getPropertyValue("--popout-fixture-token"), "23px");
  } finally {
    sourceBody.style.cssText = originalStyle;
    await mounted.unmount();
    ports.dispose();
  }
});


test("native beforeunload restores the original input before child teardown can retire listeners", async () => {
  const ports = windowPorts();
  const mounted = await mountedOwner();
  const host = mounted.owner.getPortalHost("pane-a");
  const textarea = testDom.window.document.createElement("textarea");
  host.append(textarea);
  let inputs = 0;
  const consume = () => { inputs += 1; textarea.value = ""; };
  textarea.addEventListener("input", consume);
  let teardownObserved = false;
  try {
    await act(async () => mounted.owner.open("pane-a", "Terminal", "terminal"));
    const entry = mounted.owner.get("pane-a")!;
    assert.equal(textarea.ownerDocument, ports.popups[0]!.dom.window.document);
    ports.onBeforeDocumentDestroy((childDocument) => {
      teardownObserved = true;
      // Chromium RUN05 cleared element handlers still owned by the destroyed child document.
      // This port models that boundary; it does not establish a repaired native xterm run.
      if (textarea.ownerDocument === childDocument) textarea.removeEventListener("input", consume);
      assert.equal(host.parentElement, mounted.slot(), "adoption happens before native document teardown, without a poll");
      assert.equal(textarea.ownerDocument, testDom.window.document);
    });
    await act(async () => entry.popup.close());
    assert.equal(teardownObserved, true);
    assert.equal(mounted.owner.getPortalHost("pane-a"), host);
    assert.equal(host.querySelector("textarea"), textarea);
    textarea.value = "typed after native close";
    textarea.dispatchEvent(new testDom.window.Event("input"));
    assert.equal(inputs, 1);
    assert.equal(textarea.value, "");
    await act(async () => ports.poll());
    assert.equal(mounted.owner.get("pane-a"), undefined);
    assert.deepEqual(mounted.mounts, ["pane-a"]);
    assert.deepEqual(mounted.releases, []);
  } finally {
    ports.onBeforeDocumentDestroy();
    textarea.removeEventListener("input", consume);
    textarea.remove();
    await mounted.unmount();
    ports.dispose();
  }
});

for (const mode of ["pdf", "markdown"] as const) {
  test(`a cancelled ${mode} link keeps the child preview mounted until pagehide`, async () => {
    const ports = windowPorts();
    const mounted = await mountedOwner();
    const host = mounted.owner.getPortalHost("pane-a");
    try {
      await act(async () => mounted.owner.open("pane-a", "Preview", "code-viewer"));
      const child = ports.popups[0]!.dom.window;
      const view = child.document.createElement("iframe");
      if (mode === "pdf") host.append(view);
      else host.append(child.document.createElement("article"));
      const original = view.contentWindow;
      child.dispatchEvent(new child.Event("beforeunload"));
      assert.equal(host.parentElement === mounted.owner.get("pane-a")!.contentTarget, true);
      assert.equal(view.contentWindow === original, true);
      child.dispatchEvent(new child.Event("pagehide"));
      assert.equal(host.parentElement === mounted.slot(), true);
      assert.deepEqual(mounted.releases, []);
    } finally {
      await mounted.unmount();
      ports.dispose();
    }
  });
}

test("a retained old beforeunload callback cannot dock a replacement or revive a disposed owner", async () => {
  const ports = windowPorts();
  const mounted = await mountedOwner();
  try {
    await act(async () => mounted.owner.open("pane-a", "First"));
    const old = mounted.owner.get("pane-a")!;
    await act(async () => old.popup.close());
    await act(async () => mounted.owner.open("pane-a", "Replacement"));
    const replacement = mounted.owner.get("pane-a")!;
    const host = mounted.owner.getPortalHost("pane-a");
    assert.equal(host.parentElement, replacement.contentTarget);
    ports.popups[0]!.beforeUnloadCallbacks[0]!();
    assert.equal(host.parentElement, replacement.contentTarget);
    await mounted.unmount();
    ports.popups[1]!.beforeUnloadCallbacks[0]!();
    assert.equal(mounted.releases.length, 1);
    assert.deepEqual(ports.popups.map((popup) => popup.closeCount), [1, 1]);
  } finally {
    await mounted.unmount();
    ports.dispose();
  }
});


test("native beforeunload refuses a revoked source slot without creating a replacement host", async () => {
  const ports = windowPorts();
  const mounted = await mountedOwner();
  try {
    await act(async () => mounted.owner.open("pane-a", "Terminal", "terminal"));
    const entry = mounted.owner.get("pane-a")!;
    const host = mounted.owner.getPortalHost("pane-a");
    mounted.owner.setSourceSlot("pane-a", null);
    ports.popups[0]!.beforeUnloadCallbacks[0]!();
    assert.equal(host.parentElement, entry.contentTarget);
    assert.equal(mounted.owner.getPortalHost("pane-a"), host);
    assert.equal(ports.attempts, 1);
    mounted.owner.setSourceSlot("pane-a", mounted.slot());
    await act(async () => entry.popup.close());
    assert.equal(host.parentElement, mounted.slot());
  } finally {
    await mounted.unmount();
    ports.dispose();
  }
});
