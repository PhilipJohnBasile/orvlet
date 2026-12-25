// specs/side-pane-popout-v153-row-1390.md: "Overlays opened inside a pop-out", "Child presentation
// follows the source document" and "Selection actions in a popped-out preview".
// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/sidePanePopoutDocument.row1390.test.tsx
// Disposable JSDOM windows stand in for the native child. They do not establish Electron popup
// creation, Chromium hit testing, styling or real Git/file/preview services.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { JSDOM } from "jsdom";
import {
  SidePanePopoutChrome,
  SidePanePopoutChromePortal,
  SidePanePopoutPortal,
  useSidePanePopouts,
} from "../src/app-shell/sidePanePopoutPortal.row1390.js";
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogTitle,
} from "../src/components/ui/alert-dialog.js";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from "../src/components/ui/context-menu.js";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "../src/components/ui/dialog.js";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "../src/components/ui/dropdown-menu.js";
import { HoverCard, HoverCardContent, HoverCardTrigger } from "../src/components/ui/hover-card.js";
import { Popover, PopoverContent, PopoverTrigger } from "../src/components/ui/popover.js";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "../src/components/ui/select.js";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "../src/components/ui/tooltip.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import {
  clearConversationSelectionReferenceScope,
  getConversationSelectionAddEventName,
} from "../src/lib/conversationSelectionReference.js";
import { MarkdownSelectionTooltip } from "../src/v4/MarkdownSelectionTooltip.js";
import { moveSidePaneHost } from "../src/app-shell/sidePanePopoutMove.row1390.js";

const noScroll = () => undefined;
testDom.window.HTMLElement.prototype.scrollIntoView = noScroll;
// Radix ContextMenu anchors at the pointer with the global DOMRect, as Chromium provides.
(globalThis as { DOMRect?: unknown }).DOMRect ??= testDom.window.DOMRect;

type Popup = { dom: JSDOM; closed: boolean; closeCount: number };

function windowPorts() {
  const saved = new Map(
    ["open", "setInterval", "clearInterval"].map((key) => [
      key,
      Object.getOwnPropertyDescriptor(testDom.window, key)!,
    ]),
  );
  const polls = new Set<() => void>();
  const popups: Popup[] = [];
  let onOpen: (() => void) | undefined;
  let onCreate: ((view: Window & typeof globalThis) => void) | undefined;
  Object.defineProperty(testDom.window, "open", {
    configurable: true,
    value: () => {
      const popup: Popup = {
        // A real about:blank child inherits the opener origin (see the lifecycle test).
        dom: new JSDOM("<!doctype html><html><head></head><body></body></html>", {
          url: "http://localhost/popout-port",
          pretendToBeVisual: true,
        }),
        closed: false,
        closeCount: 0,
      };
      const nativeWindow = popup.dom.window;
      nativeWindow.HTMLElement.prototype.scrollIntoView = noScroll;
      onCreate?.(nativeWindow as unknown as Window & typeof globalThis);
      Object.defineProperties(nativeWindow, {
        closed: { configurable: true, get: () => popup.closed },
        close: {
          configurable: true,
          value: () => {
            popup.closeCount += 1;
            nativeWindow.dispatchEvent(new nativeWindow.Event("beforeunload"));
            nativeWindow.dispatchEvent(new nativeWindow.Event("pagehide"));
            popup.closed = true;
          },
        },
        focus: { configurable: true, value: () => {} },
      });
      popups.push(popup);
      onOpen?.();
      return nativeWindow;
    },
  });
  Object.defineProperty(testDom.window, "setInterval", {
    configurable: true,
    value: (callback: () => void) => {
      polls.add(callback);
      return callback;
    },
  });
  Object.defineProperty(testDom.window, "clearInterval", {
    configurable: true,
    value: (callback: () => void) => {
      polls.delete(callback);
    },
  });
  return {
    popups,
    child: (index = 0) => popups[index]!.dom.window.document,
    onOpen: (callback?: () => void) => {
      onOpen = callback;
    },
    onCreate: (callback?: (view: Window & typeof globalThis) => void) => {
      onCreate = callback;
    },
    poll: () => {
      for (const poll of polls) poll();
    },
    dispose: () => {
      for (const [name, descriptor] of saved) Object.defineProperty(testDom.window, name, descriptor);
      for (const popup of popups) popup.dom.window.close();
    },
  };
}

async function mountPane(pane: ReactNode, outside: ReactNode = null) {
  return mountPanes([["pane", pane]], outside);
}

async function mountPanes(panes: ReadonlyArray<readonly [string, ReactNode]>, outside: ReactNode = null) {
  const root = createRoot(testDom.window.document.getElementById("root")!);
  let owner: ReturnType<typeof useSidePanePopouts>;
  const lifecycle = { mounts: 0, releases: 0 };
  function Lifecycle({ children }: { children: ReactNode }) {
    useEffect(() => {
      lifecycle.mounts += 1;
      return () => {
        lifecycle.releases += 1;
      };
    }, []);
    return <>{children}</>;
  }
  function Owner() {
    owner = useSidePanePopouts(true);
    return (
      <OrvletIntlProvider>
        <TooltipProvider>
          {outside}
          {panes.map(([id, pane]) => (
            <React.Fragment key={id}>
              <div data-slot={id} ref={(slot) => owner.setSourceSlot(id, slot)} />
              <SidePanePopoutPortal host={owner.getPortalHost(id)} entry={owner.get(id)}>
                <Lifecycle>{pane}</Lifecycle>
              </SidePanePopoutPortal>
              <SidePanePopoutChromePortal entry={owner.get(id)}>
                <SidePanePopoutChrome title={id} dockLabel="Dock back" onDock={() => owner.dock(id)} />
              </SidePanePopoutChromePortal>
            </React.Fragment>
          ))}
        </TooltipProvider>
      </OrvletIntlProvider>
    );
  }
  await act(async () => root.render(<Owner />));
  return {
    get owner() {
      return owner!;
    },
    lifecycle,
    open: async (id = "pane") => {
      let opened = false;
      await act(async () => {
        opened = owner!.open(id, id);
      });
      return opened;
    },
    dock: async (id = "pane") => {
      await act(async () => owner!.dock(id));
      await new Promise((resolve) => setTimeout(resolve, 0));
    },
    unmount: async () => {
      await act(async () => root.unmount());
      await new Promise((resolve) => setTimeout(resolve, 0));
    },
  };
}

const settle = () => act(async () => new Promise((resolve) => setTimeout(resolve, 30)));
const marker = (document: Document, name: string) =>
  document.querySelector<HTMLElement>(`[data-overlay="${name}"]`);

const OPEN_OVERLAYS: ReadonlyArray<readonly [string, ReactNode]> = [
  [
    "dropdown-menu",
    <DropdownMenu open modal={false} key="dropdown-menu">
      <DropdownMenuTrigger>Actions</DropdownMenuTrigger>
      <DropdownMenuContent>
        <DropdownMenuItem data-overlay="dropdown-menu">Copy path</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>,
  ],
  [
    "select",
    <Select open value="working-tree" key="select">
      <SelectTrigger aria-label="Changes source">
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        <SelectItem value="working-tree" data-overlay="select">
          Working tree
        </SelectItem>
      </SelectContent>
    </Select>,
  ],
  [
    "tooltip",
    <Tooltip open key="tooltip">
      <TooltipTrigger>Blame</TooltipTrigger>
      <TooltipContent>
        <span data-overlay="tooltip">Toggle blame</span>
      </TooltipContent>
    </Tooltip>,
  ],
  [
    "popover",
    <Popover open modal={false} key="popover">
      <PopoverTrigger>Details</PopoverTrigger>
      <PopoverContent>
        <span data-overlay="popover">Details</span>
      </PopoverContent>
    </Popover>,
  ],
  [
    "hover-card",
    <HoverCard open key="hover-card">
      <HoverCardTrigger>Author</HoverCardTrigger>
      <HoverCardContent>
        <span data-overlay="hover-card">Author card</span>
      </HoverCardContent>
    </HoverCard>,
  ],
  [
    "dialog",
    <Dialog open key="dialog">
      <DialogContent>
        <DialogTitle>Export recording</DialogTitle>
        <DialogDescription data-overlay="dialog">Choose a format.</DialogDescription>
      </DialogContent>
    </Dialog>,
  ],
  [
    "alert-dialog",
    <AlertDialog open key="alert-dialog">
      <AlertDialogContent>
        <AlertDialogTitle>Discard draft?</AlertDialogTitle>
        <AlertDialogDescription data-overlay="alert-dialog">Unsaved changes.</AlertDialogDescription>
      </AlertDialogContent>
    </AlertDialog>,
  ],
];

for (const [name, overlay] of OPEN_OVERLAYS) {
  test(`an open ${name} inside a popped-out pane renders in the child and returns on Dock back`, async () => {
    const ports = windowPorts();
    const outside = (
      <Popover open modal={false}>
        <PopoverTrigger>Outside</PopoverTrigger>
        <PopoutOutsideContent />
      </Popover>
    );
    const mounted = await mountPane(overlay, outside);
    const source = testDom.window.document;
    try {
      const docked = marker(source, name);
      assert.ok(docked, "a docked pane keeps the default source target");
      assert.equal(await mounted.open(), true);
      await settle();
      const child = ports.child();
      const popped = marker(child, name);
      assert.ok(popped, "the overlay renders in the child document");
      assert.equal(popped.ownerDocument, child);
      assert.equal(child.body.contains(popped), true);
      assert.equal(marker(source, name), null, "nothing of the pane's overlay stays in the source");
      assert.ok(marker(source, "outside"), "an overlay outside the pane keeps its source target");
      assert.equal(marker(child, "outside"), null);

      await mounted.dock();
      await settle();
      const returned = marker(source, name);
      assert.ok(returned, "after Dock back the overlay renders in the source again");
      assert.equal(returned.ownerDocument, source);
      assert.equal(marker(child, name), null);
      assert.deepEqual(mounted.lifecycle, { mounts: 1, releases: 0 }, "the pane never remounts");
    } finally {
      await mounted.unmount();
      ports.dispose();
    }
  });
}

function PopoutOutsideContent() {
  return (
    <PopoverContent>
      <span data-overlay="outside">Outside the pane</span>
    </PopoverContent>
  );
}

test("a context menu opened in the child renders there, closes with Escape and re-targets after native close", async () => {
  const ports = windowPorts();
  const mounted = await mountPane(
    <ContextMenu>
      <ContextMenuTrigger>
        <div data-context-trigger="true">Terminal output</div>
      </ContextMenuTrigger>
      <ContextMenuContent>
        <ContextMenuItem data-overlay="context-menu">Copy</ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>,
  );
  const source = testDom.window.document;
  try {
    assert.equal(await mounted.open(), true);
    const child = ports.child();
    const childWindow = ports.popups[0]!.dom.window;
    const trigger = child.querySelector<HTMLElement>("[data-context-trigger]")!;
    assert.ok(trigger, "the pane content is in the child");
    await act(async () => {
      trigger.dispatchEvent(
        new childWindow.MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 24, clientY: 32 }),
      );
    });
    await settle();
    const item = marker(child, "context-menu");
    assert.ok(item, "the context menu opens in the child window");
    assert.equal(marker(source, "context-menu"), null);
    await act(async () => {
      child.dispatchEvent(new childWindow.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    await settle();
    assert.equal(marker(child, "context-menu"), null, "Escape in the child dismisses it");

    await act(async () => {
      trigger.dispatchEvent(
        new childWindow.MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 24, clientY: 32 }),
      );
    });
    await settle();
    assert.ok(marker(child, "context-menu"));
    // Native close: pagehide returns the pane, polling retires the entry and the open menu
    // follows the pane back to the source window instead of staying in the closed child.
    await act(async () => ports.popups[0]!.dom.window.close());
    await act(async () => ports.poll());
    await settle();
    assert.equal(mounted.owner.get("pane"), undefined);
    assert.ok(marker(source, "context-menu"), "the open menu re-targets with the returned pane");
    assert.deepEqual(mounted.lifecycle, { mounts: 1, releases: 0 });
  } finally {
    await mounted.unmount();
    ports.dispose();
  }
});

test("the child follows source theme and stylesheet changes until its entry is retired", async () => {
  const source = testDom.window.document;
  const root = source.documentElement;
  const savedRoot = Array.from(root.attributes).map((attribute) => [attribute.name, attribute.value]);
  const savedBody = source.body.style.cssText;
  const base = source.createElement("style");
  base.dataset.mirror = "base";
  base.textContent = ".pane { color: black; }";
  source.head.append(base);
  root.className = "theme-orvlet-light";
  root.setAttribute("data-theme-surface", "light");
  const ports = windowPorts();
  const mounted = await mountPane(<div data-pane-body="true">Preview</div>);
  const added: Element[] = [base];
  const mirrored = (child: Document) =>
    Array.from(child.head.querySelectorAll<HTMLStyleElement>("style[data-mirror]")).map(
      (node) => `${node.dataset.mirror}:${node.textContent}`,
    );
  try {
    assert.equal(await mounted.open(), true);
    const child = ports.child();
    assert.deepEqual(mirrored(child), ["base:.pane { color: black; }"]);
    assert.notEqual(child.head.querySelector("style[data-mirror]"), base, "the child gets a clone");
    assert.equal(child.documentElement.className, "theme-orvlet-light");
    assert.equal(child.documentElement.getAttribute("data-theme-surface"), "light");

    root.className = "dark theme-orvlet-dark";
    root.removeAttribute("data-theme-surface");
    root.style.setProperty("--ui-font-size", "15px");
    root.setAttribute("data-accent", "violet");
    root.setAttribute("aria-busy", "true");
    const late = source.createElement("style");
    late.dataset.mirror = "late";
    late.textContent = ".pdf { margin: 0; }";
    source.head.append(late);
    const early = source.createElement("style");
    early.dataset.mirror = "early";
    early.textContent = ".reset {}";
    source.head.insertBefore(early, base);
    added.push(late, early);
    base.textContent = ".pane { color: white; }";
    source.body.style.setProperty("pointer-events", "none");
    await settle();

    assert.equal(child.documentElement.className, "dark theme-orvlet-dark");
    assert.equal(child.documentElement.hasAttribute("data-theme-surface"), false);
    assert.equal(child.documentElement.style.getPropertyValue("--ui-font-size"), "15px");
    assert.equal(child.documentElement.getAttribute("data-accent"), "violet");
    assert.equal(child.documentElement.hasAttribute("aria-busy"), false, "only presentation attributes");
    assert.deepEqual(mirrored(child), [
      "early:.reset {}",
      "base:.pane { color: white; }",
      "late:.pdf { margin: 0; }",
    ]);
    assert.equal(child.body.style.pointerEvents, "", "later source body locks are not mirrored");

    late.remove();
    source.head.append(early);
    await settle();
    assert.deepEqual(mirrored(child), ["base:.pane { color: white; }", "early:.reset {}"]);

    await mounted.dock();
    root.className = "after-dock";
    base.textContent = ".pane { color: red; }";
    await settle();
    assert.equal(child.documentElement.className, "dark theme-orvlet-dark", "Dock back disconnects it");
    assert.deepEqual(mirrored(child), ["base:.pane { color: white; }", "early:.reset {}"]);

    assert.equal(await mounted.open(), true);
    const second = ports.child(1);
    assert.equal(second.documentElement.className, "after-dock");
    await act(async () => ports.popups[1]!.dom.window.close());
    await act(async () => ports.poll());
    root.className = "after-native-close";
    await settle();
    assert.equal(second.documentElement.className, "after-dock", "native close polling disconnects it");

    ports.onOpen(() => mounted.owner.setSourceSlot("pane", null));
    assert.equal(await mounted.open(), false);
    ports.onOpen();
    const refused = ports.child(2);
    assert.equal(ports.popups[2]!.closeCount, 1);
    root.className = "after-refusal";
    await settle();
    assert.equal(refused.documentElement.className, "after-native-close", "a refused child is not observed");
    assert.deepEqual(mounted.lifecycle, { mounts: 1, releases: 0 });
  } finally {
    await mounted.unmount();
    ports.dispose();
    for (const node of added) node.remove();
    for (const attribute of Array.from(root.attributes)) root.removeAttribute(attribute.name);
    for (const [name, value] of savedRoot) root.setAttribute(name!, value!);
    source.body.style.cssText = savedBody;
  }
});

function SelectablePreview() {
  const rootRef = useRef<HTMLDivElement>(null);
  const scope = useMemo(() => ({}), []);
  return (
    <div ref={rootRef} data-markdown-preview="true">
      <p data-preview-text="true">Popped preview text</p>
      <MarkdownSelectionTooltip
        scopeKey={scope}
        rootRef={rootRef}
        sourceKey="file:/workspace/README.md"
        sourceTitle="README.md"
        sourcePath="/workspace/README.md"
        target={{ sessionId: "task-1390", workspaceKey: "/workspace" }}
      />
    </div>
  );
}

function selectWord(document: Document) {
  const view = document.defaultView!;
  const rangePrototype = view.Range.prototype as unknown as { getBoundingClientRect?: () => DOMRect };
  // JSDOM has no layout; a selected word needs a non-empty rectangle.
  rangePrototype.getBoundingClientRect ??= () =>
    ({ left: 10, top: 40, right: 60, bottom: 52, width: 50, height: 12, x: 10, y: 40 }) as DOMRect;
  const text = document.querySelector("[data-preview-text]")!.firstChild!;
  const range = document.createRange();
  range.setStart(text, 0);
  range.setEnd(text, 6);
  const selection = document.getSelection()!;
  selection.removeAllRanges();
  selection.addRange(range);
  document
    .querySelector("[data-markdown-preview]")!
    .dispatchEvent(new view.MouseEvent("mouseup", { bubbles: true }));
}

test("Markdown selection actions follow a popped-out preview and keep their task target", async () => {
  const ports = windowPorts();
  const mounted = await mountPane(<SelectablePreview />);
  const source = testDom.window.document;
  const events: CustomEvent[] = [];
  const onAdd = (event: Event) => events.push(event as CustomEvent);
  testDom.window.addEventListener(getConversationSelectionAddEventName(), onAdd);
  const menu = (document: Document) =>
    document.querySelector<HTMLElement>("[data-conversation-selection-tooltip]");
  try {
    assert.equal(await mounted.open(), true);
    await settle();
    const child = ports.child();
    await act(async () => selectWord(child));
    await settle();
    assert.ok(menu(child), "selecting text in the child offers the selection actions there");
    assert.equal(menu(source), null);
    const add = child.querySelector<HTMLButtonElement>("[data-conversation-selection-action='add-to-task']")!;
    await act(async () => add.click());
    assert.equal(events.length, 1);
    const detail = events[0]!.detail as {
      targetSessionId: string;
      workspaceKey: string;
      reference: { text?: string };
    };
    assert.equal(detail.targetSessionId, "task-1390");
    assert.equal(detail.workspaceKey, "/workspace");
    assert.equal(detail.reference.text, "Popped");
    assert.ok(!menu(child), "the plain selection closes after Add");
    await act(async () => {
      const paragraph = child.querySelector("[data-preview-text]")!;
      paragraph.innerHTML = 'Area <span class="katex"><math><annotation encoding="application/x-tex">x^2</annotation></math><span aria-hidden="true">x2</span></span>';
      const range = child.createRange();
      range.selectNodeContents(paragraph);
      child.getSelection()!.removeAllRanges();
      child.getSelection()!.addRange(range);
      paragraph.dispatchEvent(new child.defaultView!.MouseEvent("mouseup", { bubbles: true }));
    });
    await settle();
    const addMath = child.querySelector<HTMLButtonElement>("[data-conversation-selection-action='add-to-task']");
    assert.ok(addMath);
    await act(async () => addMath.click());
    assert.equal(events.length, 2);
    assert.equal((events[1]!.detail as typeof detail).reference.text, "Area $x^2$");
    child.querySelector("[data-preview-text]")!.textContent = "Popped preview text";
    assert.equal(menu(child), null, "the action closes the menu");

    await mounted.dock();
    await settle();
    await act(async () => selectWord(source));
    await settle();
    assert.ok(menu(source), "after Dock back the actions use the source window again");
    assert.equal(menu(child), null);
    assert.deepEqual(mounted.lifecycle, { mounts: 1, releases: 0 });
  } finally {
    testDom.window.removeEventListener(getConversationSelectionAddEventName(), onAdd);
    clearConversationSelectionReferenceScope("task-1390", "/workspace");
    source.getSelection()?.removeAllRanges();
    await mounted.unmount();
    ports.dispose();
  }
});

/** Port of Chromium's behavior: re-inserting an element discards its and its descendants' offsets. */
function discardScrollOnReinsert(view: Window & typeof globalThis) {
  const prototype = view.Element.prototype;
  const append = prototype.append;
  const reset = (element: Element) => {
    element.scrollTop = 0;
    element.scrollLeft = 0;
    if (element.shadowRoot) for (const child of Array.from(element.shadowRoot.children)) reset(child);
    for (const child of Array.from(element.children)) reset(child);
  };
  prototype.append = function (this: Element, ...nodes: Array<Node | string>) {
    for (const node of nodes) {
      if (typeof node !== "string" && node.isConnected && node.nodeType === 1) reset(node as Element);
    }
    return append.apply(this, nodes);
  };
  return () => {
    prototype.append = append;
  };
}

function ScrolledPane({ name }: { name: string }) {
  const shadowHostRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const host = shadowHostRef.current;
    if (!host || host.shadowRoot) return;
    const inner = host.ownerDocument.createElement("div");
    inner.dataset.scroll = `${name}-inner`;
    host.attachShadow({ mode: "open" }).append(inner);
  }, [name]);
  return (
    <div data-scroll={`${name}-outer`}>
      <div ref={shadowHostRef} data-shadow-host={name} />
    </div>
  );
}

test("scroll offsets, including an open shadow root, survive pop-out, Dock back and native close", async () => {
  const restoreSource = discardScrollOnReinsert(testDom.window as unknown as Window & typeof globalThis);
  const childRestores: Array<() => void> = [];
  const ports = windowPorts();
  ports.onCreate((view) => childRestores.push(discardScrollOnReinsert(view)));
  const mounted = await mountPanes([
    ["diff", <ScrolledPane name="diff" key="diff" />],
    ["preview", <ScrolledPane name="preview" key="preview" />],
  ]);
  const host = (id: string) => mounted.owner.getPortalHost(id);
  const outer = (id: string) => host(id).querySelector<HTMLElement>(`[data-scroll="${id}-outer"]`)!;
  const inner = (id: string) =>
    host(id).querySelector<HTMLElement>(`[data-shadow-host="${id}"]`)!.shadowRoot!
      .querySelector<HTMLElement>(`[data-scroll="${id}-inner"]`)!;
  const offsets = (id: string) => [outer(id).scrollTop, outer(id).scrollLeft, inner(id).scrollTop];
  try {
    outer("diff").scrollTop = 120;
    outer("diff").scrollLeft = 8;
    inner("diff").scrollTop = 45;
    const control = testDom.window.document.createElement("div");
    testDom.window.document.body.append(control);
    control.scrollTop = 5;
    testDom.window.document.body.append(control);
    assert.equal(control.scrollTop, 0, "the port discards offsets on re-insertion");
    control.remove();

    assert.equal(await mounted.open("diff"), true);
    assert.equal(host("diff").ownerDocument, ports.child(0));
    assert.deepEqual(offsets("diff"), [120, 8, 45], "pop-out keeps the pane's scroll offsets");

    outer("diff").scrollTop = 300;
    const reinsertions: MutationRecord[] = [];
    const observer = new (ports.popups[0]!.dom.window.MutationObserver)((records) =>
      reinsertions.push(...records),
    );
    observer.observe(mounted.owner.get("diff")!.contentTarget, { childList: true });
    assert.equal(await mounted.open("preview"), true, "another pane pops out");
    await settle();
    reinsertions.push(...observer.takeRecords());
    observer.disconnect();
    assert.deepEqual(reinsertions, [], "an existing pop-out host is not re-inserted");
    assert.deepEqual(offsets("diff"), [300, 8, 45]);

    await mounted.dock("diff");
    assert.equal(host("diff").parentElement, testDom.window.document.querySelector('[data-slot="diff"]'));
    assert.deepEqual(offsets("diff"), [300, 8, 45], "Dock back keeps the offsets scrolled in the child");

    outer("preview").scrollTop = 210;
    inner("preview").scrollTop = 33;
    await act(async () => ports.popups[1]!.dom.window.close());
    assert.ok(host("preview").parentElement === testDom.window.document.querySelector('[data-slot="preview"]'), "pagehide returns the preview to the original slot");
    assert.deepEqual(offsets("preview"), [210, 0, 33], "native close keeps the offsets");
    await act(async () => ports.poll());
    await settle();
    assert.deepEqual(offsets("preview"), [210, 0, 33]);
    assert.deepEqual(mounted.lifecycle, { mounts: 2, releases: 0 });
  } finally {
    await mounted.unmount();
    ports.onCreate();
    ports.dispose();
    for (const restore of childRestores) restore();
    restoreSource();
  }
});

test("a clamped immediate restore is retried on the next frame unless something scrolled since", () => {
  const destinationDom = new JSDOM("<!doctype html><html><body><div id=slot></div></body></html>", {
    url: "http://localhost/popout-port",
  });
  const frames: FrameRequestCallback[] = [];
  Object.defineProperty(destinationDom.window, "requestAnimationFrame", {
    configurable: true,
    value: (callback: FrameRequestCallback) => frames.push(callback),
  });
  const source = testDom.window.document;
  const host = source.createElement("div");
  source.body.append(host);
  // Until the destination's first frame, layout is incomplete and offsets clamp to 40.
  let layoutReady = false;
  const scrolled = (name: string) => {
    const element = source.createElement("div");
    element.dataset.name = name;
    let top = 0;
    let scrolledIn: Document = source;
    Object.defineProperty(element, "scrollTop", {
      configurable: true,
      // Moving to another document discards the offset, as in Chromium.
      get: () => (element.ownerDocument === scrolledIn ? top : 0),
      set: (value: number) => {
        scrolledIn = element.ownerDocument;
        top = scrolledIn === source || layoutReady ? value : Math.min(value, 40);
      },
    });
    host.append(element);
    return element;
  };
  const kept = scrolled("kept");
  const userScrolled = scrolled("user");
  kept.scrollTop = 500;
  userScrolled.scrollTop = 400;
  try {
    const slot = destinationDom.window.document.getElementById("slot")!;
    moveSidePaneHost(host, slot);
    assert.equal(host.parentElement, slot);
    assert.equal(kept.scrollTop, 40, "the immediate restore is clamped by incomplete layout");
    assert.equal(userScrolled.scrollTop, 40);
    layoutReady = true;
    userScrolled.scrollTop = 12;
    assert.equal(frames.length, 1);
    frames[0]!(0);
    assert.equal(kept.scrollTop, 500, "the next frame applies the recorded offset");
    assert.equal(userScrolled.scrollTop, 12, "a scroll since the immediate restore wins");
  } finally {
    host.remove();
    destinationDom.window.close();
  }
});

test("an unmeasured child width counts as unknown until the child reports its layout", async () => {
  const ports = windowPorts();
  const mounted = await mountPane(<div data-pane-body="true">Editor</div>);
  try {
    assert.equal(await mounted.open(), true);
    await settle();
    // JSDOM never lays out: the child reports zero, which must not read as a too-narrow pane.
    assert.equal(mounted.owner.getContentWidth("pane"), null);
    const entry = mounted.owner.get("pane")!;
    Object.defineProperty(entry.contentTarget, "clientWidth", { configurable: true, get: () => 640 });
    await act(async () => {
      entry.popup.dispatchEvent(new (ports.popups[0]!.dom.window.Event)("resize"));
    });
    assert.equal(mounted.owner.getContentWidth("pane"), 640);
  } finally {
    await mounted.unmount();
    ports.dispose();
  }
});

test("a select in a pop-out anchors to its trigger in the child window", async () => {
  const ports = windowPorts();
  const mounted = await mountPane(
    <Select open value="working-tree">
      <SelectTrigger aria-label="Changes source">
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        <SelectItem value="working-tree">Working tree</SelectItem>
      </SelectContent>
    </Select>,
  );
  const source = testDom.window.document;
  const placement = (document: Document) =>
    document.querySelector('[data-slot="select-content"]')?.getAttribute("data-align-trigger");
  try {
    assert.equal(placement(source), "false", "a docked select uses anchored popper placement (DESIGN.md)");
    assert.equal(await mounted.open(), true);
    await settle();
    assert.equal(placement(ports.child()), "false", "the child measures its own viewport");
    assert.equal(placement(source), undefined, "the open select leaves the source window when popped out");
    await mounted.dock();
    await settle();
    assert.equal(placement(source), "false");
  } finally {
    await mounted.unmount();
    ports.dispose();
  }
});

test("the file editor's color picker opens in the pop-out window that shows the swatch", async () => {
  const { EditorState } = await import("@codemirror/state");
  const { EditorView } = await import("@codemirror/view");
  const { colorSwatches, closeColorPicker, openColorPickerInput } = await import(
    "../src/file-editor/codemirror/colorSwatches.js"
  );
  const childDom = new JSDOM("<!doctype html><html><body><div id='editor'></div></body></html>", {
    url: "http://localhost/popout-port",
    pretendToBeVisual: true,
  });
  const childWindow = childDom.window;
  // JSDOM has no layout; CodeMirror only needs these to exist.
  const rangePrototype = childWindow.Range.prototype as unknown as Record<string, unknown>;
  rangePrototype.getClientRects = () => [];
  rangePrototype.getBoundingClientRect = () => ({ left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0 });
  const view = new EditorView({
    parent: childWindow.document.getElementById("editor")!,
    state: EditorState.create({ doc: "a { color: #ff0000; }", extensions: [colorSwatches()] }),
  });
  try {
    const swatch = view.dom.querySelector<HTMLElement>(".cm-color-swatch")!;
    assert.ok(swatch, "the swatch renders in the child document");
    swatch.dispatchEvent(new childWindow.MouseEvent("mousedown", { bubbles: true, cancelable: true }));
    const input = openColorPickerInput();
    assert.ok(input);
    assert.equal(input.ownerDocument, childWindow.document, "the picker input belongs to the child");
    assert.equal(childWindow.document.body.contains(input), true);
    assert.equal(testDom.window.document.querySelector('input[type="color"]'), null);
    await new Promise((resolve) => setTimeout(resolve, 5));
    childWindow.document.body.dispatchEvent(new childWindow.MouseEvent("pointerdown", { bubbles: true }));
    assert.equal(input.isConnected, false, "an outside press in the child removes it");
  } finally {
    closeColorPicker();
    view.destroy();
    childWindow.close();
  }
});

/**
 * Port of Chromium's constructed-stylesheet rules (JSDOM has none): a shadow root accepts only
 * sheets constructed by its host's document, and moving a host to another document empties the
 * list of every shadow root it carries.
 */
function constructedSheetPort(views: ReadonlyArray<Window & typeof globalThis>) {
  const lists = new WeakMap<ShadowRoot, CSSStyleSheet[]>();
  const restores: Array<() => void> = [];
  const empty = (element: Element) => {
    if (element.shadowRoot) {
      lists.delete(element.shadowRoot);
      for (const child of Array.from(element.shadowRoot.querySelectorAll("*"))) empty(child);
    }
    for (const child of Array.from(element.children)) empty(child);
  };
  const install = (view: Window & typeof globalThis) => {
    const shadowPrototype = view.ShadowRoot.prototype;
    Object.defineProperty(shadowPrototype, "adoptedStyleSheets", {
      configurable: true,
      get(this: ShadowRoot) {
        return lists.get(this) ?? [];
      },
      set(this: ShadowRoot, sheets: CSSStyleSheet[]) {
        const SheetConstructor = this.host.ownerDocument.defaultView!.CSSStyleSheet;
        if (!sheets.every((sheet) => sheet instanceof SheetConstructor)) {
          throw new view.DOMException("Sharing constructed stylesheets in multiple documents is not allowed", "NotAllowedError");
        }
        lists.set(this, [...sheets]);
      },
    });
    const elementPrototype = view.Element.prototype;
    const append = elementPrototype.append;
    elementPrototype.append = function (this: Element, ...nodes: Array<Node | string>) {
      for (const node of nodes) {
        if (typeof node !== "string" && node.nodeType === 1 && node.ownerDocument !== this.ownerDocument) {
          empty(node as Element);
        }
      }
      return append.apply(this, nodes);
    };
    restores.push(() => {
      Reflect.deleteProperty(shadowPrototype, "adoptedStyleSheets");
      elementPrototype.append = append;
    });
  };
  for (const view of views) install(view);
  return { install, restore: () => restores.forEach((restore) => restore()) };
}

const STYLED_TAG = "styled-box-row1390";

function StyledPane() {
  const [added, setAdded] = useState(false);
  return (
    <div>
      {React.createElement(STYLED_TAG, { "data-box": "before" })}
      {added
        ? React.createElement(STYLED_TAG, {
            "data-box": "after",
            // Like the diff renderer: an element the child never upgraded gets an open shadow root.
            ref: (element: HTMLElement | null) => {
              if (element && !element.shadowRoot) element.attachShadow({ mode: "open" });
            },
          })
        : null}
      {added
        ? React.createElement(STYLED_TAG, {
            "data-box": "late",
            ref: (element: HTMLElement | null) => {
              if (element && !element.shadowRoot) {
                setTimeout(() => element.attachShadow({ mode: "open" }), 20);
              }
            },
          })
        : null}
      <button type="button" data-add-box="true" onClick={() => setAdded(true)}>
        Add
      </button>
    </div>
  );
}

test("shadow roots keep their adopted styles across pop-out, child-created elements and Dock back", async () => {
  const sourceView = testDom.window as unknown as Window & typeof globalThis;
  const port = constructedSheetPort([sourceView]);
  const original = new testDom.window.CSSStyleSheet();
  original.replaceSync(".code { color: rgb(1, 2, 3); }");
  if (!testDom.window.customElements.get(STYLED_TAG)) {
    testDom.window.customElements.define(
      STYLED_TAG,
      class extends testDom.window.HTMLElement {
        constructor() {
          super();
          if (this.shadowRoot) return;
          this.attachShadow({ mode: "open" }).adoptedStyleSheets = [original];
        }
      },
    );
  }
  const ports = windowPorts();
  ports.onCreate((view) => port.install(view));
  const mounted = await mountPane(<StyledPane />);
  const host = mounted.owner.getPortalHost("pane");
  const sheets = (name: string) =>
    host.querySelector(`[data-box="${name}"]`)?.shadowRoot?.adoptedStyleSheets ?? [];
  try {
    assert.equal(sheets("before")[0], original, "the source element adopts its definition's sheet");
    assert.equal(await mounted.open(), true);
    const childView = ports.popups[0]!.dom.window;
    const [moved] = sheets("before");
    assert.ok(moved instanceof childView.CSSStyleSheet, "the child gets a sheet of its own document");
    assert.match(moved.cssRules[0]!.cssText, /rgb\(1, 2, 3\)/u);

    const add = ports.child().querySelector<HTMLButtonElement>("[data-add-box]")!;
    await act(async () => add.click());
    await act(async () => new Promise((resolve) => setTimeout(resolve, 120)));
    assert.equal(childView.customElements.get(STYLED_TAG), undefined, "the child registry never upgrades it");
    assert.equal(sheets("after")[0], moved, "a child-created element gets the same child sheet");
    assert.equal(sheets("late")[0], moved, "a shadow root attached frames later is completed too");

    await mounted.dock();
    for (const name of ["before", "after", "late"]) {
      assert.equal(sheets(name)[0], original, `${name}: Dock back restores the source sheet`);
    }
    assert.deepEqual(mounted.lifecycle, { mounts: 1, releases: 0 });
  } finally {
    await mounted.unmount();
    ports.onCreate();
    ports.dispose();
    port.restore();
  }
});

/**
 * Port of Chromium's media element moves (JSDOM plays no media): removal pauses, and a move to
 * another document restarts the load, which reports `loadedmetadata` again shortly after.
 */
function mediaPort(element: HTMLMediaElement) {
  const state = { currentTime: 0, paused: true, readyState: 4, document: element.ownerDocument, plays: 0 };
  Object.defineProperties(element, {
    currentTime: { configurable: true, get: () => state.currentTime, set: (value: number) => { state.currentTime = value; } },
    paused: { configurable: true, get: () => state.paused },
    readyState: { configurable: true, get: () => state.readyState },
    currentSrc: { configurable: true, get: () => (state.readyState > 0 ? "orvlet-media://preview/clip.mp4" : "") },
    play: {
      configurable: true,
      value: () => {
        state.plays += 1;
        state.paused = false;
        return Promise.resolve();
      },
    },
  });
  const check = () => {
    if (element.ownerDocument === state.document) return;
    state.document = element.ownerDocument;
    state.paused = true;
    state.readyState = 0;
    state.currentTime = 0;
  };
  // Hold the simulated load until the test has observed the pre-metadata state.
  const finishLoad = () => {
    assert.equal(state.readyState, 0);
    state.readyState = 1;
    element.dispatchEvent(new (element.ownerDocument.defaultView!.Event)("loadedmetadata"));
  };
  return { state, check, finishLoad };
}

test("a playing media preview keeps its position and keeps playing across pop-out and Dock back", async () => {
  const ports = windowPorts();
  const moved: Array<() => void> = [];
  const restoreAppends: Array<() => void> = [];
  const patchAppend = (view: Window & typeof globalThis) => {
    const prototype = view.Element.prototype;
    const append = prototype.append;
    prototype.append = function (this: Element, ...nodes: Array<Node | string>) {
      const result = append.apply(this, nodes);
      for (const check of moved) check();
      return result;
    };
    restoreAppends.push(() => {
      prototype.append = append;
    });
  };
  patchAppend(testDom.window as unknown as Window & typeof globalThis);
  ports.onCreate(patchAppend);
  const mounted = await mountPane(
    <div className="media">
      <video data-media="clip" controls preload="metadata" />
    </div>,
  );
  const video = mounted.owner.getPortalHost("pane").querySelector<HTMLVideoElement>("[data-media=clip]")!;
  const media = mediaPort(video);
  moved.push(media.check);
  try {
    await video.play();
    video.currentTime = 42;
    video.volume = 0.4;
    assert.equal(await mounted.open(), true);
    assert.equal(video.ownerDocument, ports.child());
    assert.equal(video.paused, true, "the port restarted the load");
    await act(async () => media.finishLoad());
    assert.equal(video.currentTime, 42, "the position is restored after the new load's metadata");
    assert.equal(video.paused, false, "playback resumes in the child");
    assert.equal(video.volume, 0.4);

    video.currentTime = 57;
    await mounted.dock();
    await act(async () => media.finishLoad());
    assert.equal(video.ownerDocument, testDom.window.document);
    assert.equal(video.currentTime, 57, "Dock back keeps the position reached in the child");
    assert.equal(video.paused, false);
    assert.equal(media.state.plays, 3);
    assert.deepEqual(mounted.lifecycle, { mounts: 1, releases: 0 });
  } finally {
    await mounted.unmount();
    ports.onCreate();
    ports.dispose();
    for (const restore of restoreAppends) restore();
  }
});
