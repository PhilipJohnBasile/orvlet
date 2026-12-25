// Row 1579: real mounted controls and search routing. JSDOM does not prove pixel bounds or PTYs.
import "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act, useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import type { SearchAddon } from "@xterm/addon-search";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { createTestSettingsServices, TestProviders } from "./providerTestHarness.js";
import { TerminalPanelToolbar } from "../src/terminal/TerminalPanelToolbar.js";
import {
  TerminalSearchBar,
  type TerminalSearchCommand,
} from "../src/terminal/TerminalSearchBar.js";
import {
  terminalInstanceRegistry,
  type TerminalInstanceEntry,
} from "../src/terminal/terminalInstanceRegistry.js";
import {
  noteTerminalSearchKeyAction,
  registerTerminalSearchTarget,
} from "../src/terminal/terminalSearch.js";

async function mount() {
  const container = document.createElement("div");
  container.style.width = "240px";
  document.body.append(container);
  const root = createRoot(container);
  const requests: string[] = [];
  const searchCalls: string[] = [];
  let sequence = 0;
  function SearchHost({ id }: { id: string }) {
    const host = useRef<HTMLDivElement>(null);
    const terminal = useRef<HTMLTextAreaElement>(null);
    const [command, setCommand] = useState<TerminalSearchCommand | null>(null);
    const open = useRef(false);
    open.current = command !== null;
    const [addon] = useState(
      () =>
        ({
          onDidChangeResults: () => ({ dispose() {} }),
          clearDecorations: () => searchCalls.push(`${id}:clear`),
          findNext: (query: string) => {
            searchCalls.push(`${id}:next:${query}`);
            return true;
          },
          findPrevious: (query: string) => {
            searchCalls.push(`${id}:previous:${query}`);
            return true;
          },
        }) as unknown as SearchAddon,
    );
    useEffect(() => {
      const unregisterSearch = registerTerminalSearchTarget(host.current!, {
        isOpen: () => open.current,
        run: (action) =>
          setCommand({ kind: action === "open" ? "focus" : action, seq: ++sequence }),
      });
      const unregisterEntry = terminalInstanceRegistry.register({
        sessionId: id,
        workspaceKey: `remote:${id}:/same/path`,
        term: { element: terminal.current, focus: () => terminal.current?.focus() },
        request: ({ kind }) => requests.push(`${id}:${kind}`),
      } as TerminalInstanceEntry);
      return () => {
        unregisterSearch();
        unregisterEntry();
      };
    }, [id]);
    return (
      <div ref={host} data-terminal-session="" data-session={id}>
        <textarea ref={terminal} aria-label={`Terminal ${id}`} defaultValue="unsent shell input" />
        {command ? (
          <TerminalSearchBar
            addon={addon}
            command={command}
            onClose={() => {
              setCommand(null);
              terminal.current?.focus();
            }}
          />
        ) : null}
      </div>
    );
  }
  const actions: string[] = [];
  function Harness({
    activeSessionId = "a",
    panel = true,
  }: {
    activeSessionId?: string | null;
    panel?: boolean;
  }) {
    // The toolbar's settings menu (specs/ui-in-context-settings.md) reads its values through
    // useServices and useSettings; the app mounts it inside both providers, so the harness does too.
    const services = createTestSettingsServices(
      {},
      {
        terminalService: {
          getBackgroundTerminalStatus: async () => ({ supported: true, running: 0, otherVersion: false }),
        },
      },
    );
    return (
      <OrvletIntlProvider>
       <TestProviders services={services}>
        <TerminalPanelToolbar
          activeSessionId={activeSessionId}
          {...(panel
            ? {
                terminalCount: 2,
                split: true,
                onToggleSplit: () => actions.push("split"),
                broadcast: true,
                onToggleBroadcast: () => actions.push("stop-broadcast"),
                onOpenWorkflows: () => actions.push("workflows"),
                onOpenClips: () => actions.push("clips"),
                onOpenOverview: () => actions.push("overview"),
              }
            : { recordingAvailable: false })}
        />
        <SearchHost id="a" />
        <SearchHost id="b" />
       </TestProviders>
      </OrvletIntlProvider>
    );
  }
  const render = async (props: React.ComponentProps<typeof Harness> = {}) => {
    await act(async () => root.render(<Harness {...props} />));
  };
  await render();
  return {
    container,
    requests,
    searchCalls,
    actions,
    render,
    button: (label: string) =>
      container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`),
    close: async () => {
      await act(async () => root.unmount());
      container.remove();
    },
  };
}

test("toolbar Search opens its registered terminal despite another terminal's focus and a recent keyboard search", async () => {
  const m = await mount();
  try {
    const original = m.container.querySelector<HTMLTextAreaElement>('[aria-label="Terminal a"]')!;
    m.container.querySelector<HTMLTextAreaElement>('[aria-label="Terminal b"]')!.focus();
    noteTerminalSearchKeyAction("open");
    const search = m.button("Search terminal");
    assert.ok(search, "Search must be discoverable without knowing the keyboard shortcut");
    await act(async () => {
      search.focus();
      search.click();
    });
    const target = m.container.querySelector('[data-session="a"]')!;
    const input = target.querySelector<HTMLInputElement>("input")!;
    assert.ok(input, "the selected terminal owns the find field");
    assert.equal(m.container.querySelector('[data-session="b"] input'), null);
    assert.equal(document.activeElement, input);
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        input,
        "needle",
      );
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    assert.ok(m.searchCalls.includes("a:next:needle"));
    const findButton = (title: string) =>
      target.querySelector<HTMLButtonElement>(`button[title="${title}"]`)!;
    await act(async () => findButton("Previous match").click());
    assert.ok(m.searchCalls.includes("a:previous:needle"));
    await act(async () => findButton("Match case").click());
    assert.equal(findButton("Match case").getAttribute("aria-pressed"), "true");
    await act(async () =>
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })),
    );
    assert.equal(target.querySelector("input"), null);
    assert.equal(document.activeElement, original);
    assert.equal(original.value, "unsent shell input");
    assert.deepEqual(m.requests, [], "search cannot dispatch terminal workbench or shell commands");
  } finally {
    await m.close();
  }
});

test("controls follow the active registry entry and disable safely while a terminal is unavailable", async () => {
  const m = await mount();
  try {
    await m.render({ activeSessionId: "unavailable" });
    assert.equal(m.button("Command blocks")?.disabled, true);
    assert.equal(m.button("Search terminal")?.disabled, true);
    await m.render({ activeSessionId: "b" });
    await act(async () => m.button("Command blocks")!.click());
    assert.deepEqual(m.requests, ["b:blocks"]);
    await m.render({ activeSessionId: null });
    assert.equal(m.button("Search terminal")?.disabled, true);
  } finally {
    await m.close();
  }
});

test("broadcast Stop and split use their existing callbacks without touching a terminal command", async () => {
  const m = await mount();
  try {
    const stop = m.container.querySelector<HTMLButtonElement>(
      '[data-testid="terminal-broadcast-banner"] button',
    );
    assert.ok(stop, "broadcast always keeps its explicit Stop action");
    await act(async () => {
      stop.click();
      m.button("Split view")!.click();
    });
    assert.deepEqual(m.actions, ["stop-broadcast", "split"]);
    assert.deepEqual(m.requests, []);
  } finally {
    await m.close();
  }
});

test("side-pane tools expose real session actions without unavailable panel dialogs or recording", async () => {
  const m = await mount();
  try {
    await m.render({ panel: false });
    assert.ok(m.button("Search terminal"));
    assert.ok(m.button("Command blocks"));
    assert.equal(m.button("Split view"), null, "side-pane splitting belongs to its outer header");
    const tools = m.button("Terminal tools")!;
    await act(async () => {
      tools.focus();
      tools.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    });
    const menuItems = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]'));
    const editor = menuItems.find((item) => item.textContent?.includes("Command editor"));
    assert.ok(editor);
    assert.ok(
      menuItems.every(
        (item) => !/Workflows|Clips|Overview|Record Terminal/.test(item.textContent ?? ""),
      ),
    );
    await act(async () => editor.click());
    assert.deepEqual(m.requests, ["a:editor"]);
  } finally {
    await m.close();
  }
});

test("choosing Search from Terminal tools leaves keyboard focus in the find field", async () => {
  const m = await mount();
  try {
    const tools = m.button("Terminal tools")!;
    await act(async () => {
      tools.focus();
      tools.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    });
    const searchItem = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]')).find(
      (item) => item.textContent?.startsWith("Search terminal"),
    );
    assert.ok(searchItem);
    await act(async () => {
      searchItem.click();
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    const input = m.container.querySelector('[data-session="a"] input');
    assert.ok(input);
    assert.equal(
      document.activeElement,
      input,
      "menu close must not take focus back from terminal search",
    );
  } finally {
    await m.close();
  }
});
