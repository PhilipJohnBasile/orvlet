// specs/quick-quote-toolbar.md, row 2675: the toolbar appears for a selection inside an enabled
// surface, copies it, and its three actions append the right Markdown. Run (from packages/ui):
// node --import tsx --experimental-test-module-mocks --test test/quickQuoteToolbar.test.tsx
import "./domGlobals.js";
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";

let settingsValue: Record<string, unknown> = { quickQuoteSurfaces: ["conversation", "files", "artifacts"] };
mock.module(new URL("../src/hooks/useSettingService.ts", import.meta.url), {
  namedExports: {
    useSettings: () => ({ settings: settingsValue, update: async () => {} }),
    useOptionalSettingsSnapshot: () => settingsValue,
    useOptionalSettingsUpdate: () => async () => {},
    useRecentProjects: () => ({ projects: [], setProjects: () => {} }),
  },
});
mock.module(new URL("../src/hooks/usePlatform.tsx", import.meta.url), {
  namedExports: {
    PlatformProvider: ({ children }: { children: React.ReactNode }) => children,
    usePlatform: () => ({}),
    useOptionalPlatform: () => undefined,
  },
});

const { OrvletIntlProvider } = await import("../src/i18n/IntlProvider.js");
const { ArtifactOpenerProvider } = await import("../src/artifacts/ArtifactOpenerContext.js");
const { QuickQuoteToolbar } = await import("../src/quick-quote/QuickQuoteToolbar.js");
const shared = await import("@orvlet/shared");

const copied: string[] = [];
Object.defineProperty(document.defaultView!.navigator, "clipboard", {
  configurable: true,
  value: { writeText: async (text: string) => copied.push(text) },
});
// JSDOM has no layout, so the range reports a real box for the positioning check.
const range = document.defaultView!.Range.prototype as unknown as {
  getBoundingClientRect: () => DOMRect;
};
range.getBoundingClientRect = () => ({ left: 20, top: 20, width: 120, height: 18, right: 140, bottom: 38, x: 20, y: 20, toJSON: () => ({}) }) as DOMRect;

const quoteEvents: Array<{ targetSessionId: string; workspaceKey: string; markdown: string }> = [];
window.addEventListener("orvlet:composer-insert-quote", (event) => {
  quoteEvents.push((event as CustomEvent).detail);
});

function selectIn(element: HTMLElement) {
  const selection = window.getSelection()!;
  const node = element.firstChild!;
  const range = document.createRange();
  range.setStart(node, 0);
  range.setEnd(node, node.textContent!.length);
  selection.removeAllRanges();
  selection.addRange(range);
  document.dispatchEvent(new window.MouseEvent("mouseup", { bubbles: true }));
}

const settle = () => new Promise<void>((done) => setTimeout(done, 20));

async function mount(ownerDocument = document) {
  const container = document.getElementById("root")!;
  container.innerHTML = "";
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <OrvletIntlProvider>
        <ArtifactOpenerProvider available taskId="task-2675" workspacePath="/work/project" onOpen={() => {}}>
          <QuickQuoteToolbar ownerDocument={ownerDocument} />
        </ArtifactOpenerProvider>
      </OrvletIntlProvider>,
    );
  });
  return root;
}

test("surface normalization and enablement", () => {
  assert.deepEqual(shared.normalizeQuickQuoteSurfaces(["files", "files", "nope"]), ["files"]);
  assert.deepEqual(shared.normalizeQuickQuoteSurfaces("bad"), [...shared.DEFAULT_QUICK_QUOTE_SURFACES]);
  assert.equal(shared.quickQuoteEnabledFor(["files"], "files"), true);
  assert.equal(shared.quickQuoteEnabledFor(["files"], "conversation"), false);
  assert.equal(shared.quickQuoteEnabledFor(undefined, "artifacts"), true);
});

test("the translation and ask prompts quote the text and name the language", () => {
  const text = "First line\nSecond line";
  const translate = shared.buildQuickQuotePrompt(text, "French");
  assert.match(translate, /^Translate the following text into French\./u);
  assert.match(translate, /> First line\n> Second line/u);
  const ask = shared.buildQuickAskPrompt(text);
  assert.match(ask, /^Explain the following text/u);
  assert.match(ask, /> First line/u);
  assert.equal(shared.localeLanguageName("fr-FR"), "French");
  assert.equal(shared.normalizeQuickQuoteText("  hi  "), "hi");
  assert.equal(shared.normalizeQuickQuoteText("   "), null);
  assert.equal(shared.normalizeQuickQuoteText("x".repeat(shared.QUICK_QUOTE_MAX_CHARS + 1)), null);
});

test("a selection in an enabled marked surface shows the toolbar, copies once and quotes", async () => {
  copied.length = 0;
  quoteEvents.length = 0;
  settingsValue = { quickQuoteSurfaces: ["conversation", "files", "artifacts"] };
  const root = await mount();
  const surface = document.createElement("div");
  surface.setAttribute("data-quick-quote-surface", "files");
  const paragraph = document.createElement("p");
  paragraph.textContent = "The selected sentence.";
  surface.appendChild(paragraph);
  document.body.appendChild(surface);
  try {
    await act(async () => {
      selectIn(paragraph);
      await settle();
    });
    const toolbar = document.querySelector("[data-testid='quick-quote-toolbar']");
    assert.ok(toolbar, "the toolbar is shown");
    assert.equal(toolbar!.getAttribute("data-quick-quote-surface"), "files");
    assert.deepEqual(copied, ["The selected sentence."]);

    const quote = document.querySelector("[data-quick-quote-action='quote']");
    await act(async () => {
      quote!.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      (quote as HTMLButtonElement).click();
    });
    await act(async () => {
      for (const key of ["Enter", " ", "Tab", "i", "l", "Meta"]) {
        document.dispatchEvent(new window.KeyboardEvent("keyup", { key, metaKey: key === "i" || key === "l", bubbles: true }));
      }
      await settle();
    });
    assert.equal(quoteEvents.length, 1);
    assert.equal(quoteEvents[0]?.targetSessionId, "task-2675");
    assert.equal(quoteEvents[0]?.workspaceKey, "/work/project");
    assert.match(quoteEvents[0]?.markdown ?? "", /The selected sentence\./u);
    assert.equal(Boolean(document.querySelector("[data-testid='quick-quote-toolbar']")), false, "the toolbar stays closed on key release");
    const state = () => Boolean(document.querySelector("[data-testid='quick-quote-toolbar']"));
    await act(async () => {
      const consumed = new window.KeyboardEvent("keydown", { key: "a", metaKey: true, bubbles: true, cancelable: true });
      consumed.preventDefault();
      document.dispatchEvent(consumed);
      await settle();
    });
    assert.equal(state(), false, "another control consumed Select All");
    const range = window.getSelection()!.getRangeAt(0);
    const node = paragraph.firstChild as Text;
    node.appendData("  ");
    await act(async () => {
      document.dispatchEvent(new window.KeyboardEvent("keydown", { key: "a", metaKey: true, shiftKey: true, bubbles: true }));
      range.setEnd(node, node.length - 1);
      await settle();
    });
    assert.equal(state(), false, "Command+Shift+A is not a selection action");
    await act(async () => {
      document.dispatchEvent(new window.KeyboardEvent("keydown", { key: "ArrowRight", shiftKey: true, bubbles: true }));
      await settle();
    });
    assert.equal(state(), false, "unchanged text stays dismissed");
    for (const combo of [{ key: "a", metaKey: true }, { key: "ArrowRight", shiftKey: true }]) {
      await act(async () => {
        document.dispatchEvent(new window.KeyboardEvent("keydown", { ...combo, bubbles: true }));
        range.setEnd(node, combo.metaKey ? node.length : node.length - 1);
        document.dispatchEvent(new window.KeyboardEvent("keyup", { key: combo.metaKey ? "Meta" : "Shift", bubbles: true }));
        await settle();
      });
      assert.equal(state(), true, "selection opens without a letter or arrow keyup");
      await act(async () => {
        const escape = new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
        document.dispatchEvent(escape);
        assert.equal(escape.defaultPrevented, true, "the visible toolbar handles Escape before Stop");
      });
      assert.equal(state(), false, "the toolbar closes even when keyup is absent");
      await act(async () => {
        document.dispatchEvent(new window.KeyboardEvent("keyup", { key: "Escape", bubbles: true }));
        const second = new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
        document.dispatchEvent(second);
        assert.equal(second.defaultPrevented, false, "a subsequent Escape reaches Stop");
      });
    }
    assert.equal(copied.length, 1, "a repeated range must not copy again");
  } finally {
    surface.remove();
    await act(async () => root.unmount());
  }
});

test("translate appends the translation request, ask appends the explanation request", async () => {
  settingsValue = { quickQuoteSurfaces: ["files"] };
  const root = await mount();
  const surface = document.createElement("div");
  surface.setAttribute("data-quick-quote-surface", "files");
  const paragraph = document.createElement("p");
  paragraph.textContent = "Bonjour le monde.";
  surface.appendChild(paragraph);
  document.body.appendChild(surface);
  try {
    quoteEvents.length = 0;
    await act(async () => {
      selectIn(paragraph);
      await settle();
    });
    const translate = document.querySelector("[data-quick-quote-action='translate']");
    await act(async () => {
      (translate as HTMLButtonElement).click();
    });
    assert.equal(quoteEvents.length, 1);
    assert.match(quoteEvents[0]?.markdown ?? "", /^Translate the following text into English\./u);
    assert.match(quoteEvents[0]?.markdown ?? "", /> Bonjour le monde\./u);

    quoteEvents.length = 0;
    await act(async () => {
      selectIn(paragraph);
      await settle();
    });
    const ask = document.querySelector("[data-quick-quote-action='ask']");
    await act(async () => {
      (ask as HTMLButtonElement).click();
    });
    assert.equal(quoteEvents.length, 1);
    assert.match(quoteEvents[0]?.markdown ?? "", /^Explain the following text/u);
  } finally {
    surface.remove();
    await act(async () => root.unmount());
  }
});

test("a switched-off surface shows nothing and does not copy", async () => {
  settingsValue = { quickQuoteSurfaces: ["conversation"] };
  copied.length = 0;
  const root = await mount();
  const surface = document.createElement("div");
  surface.setAttribute("data-quick-quote-surface", "files");
  const paragraph = document.createElement("p");
  paragraph.textContent = "Not for the toolbar.";
  surface.appendChild(paragraph);
  document.body.appendChild(surface);
  try {
    await act(async () => {
      selectIn(paragraph);
      await settle();
    });
    assert.equal(document.querySelector("[data-testid='quick-quote-toolbar']"), null);
    assert.deepEqual(copied, []);
  } finally {
    surface.remove();
    await act(async () => root.unmount());
  }
});

test("a file quote can recover an open code block without any light DOM text", async () => {
  settingsValue = { quickQuoteSurfaces: ["files"] };
  const root = await mount();
  const surface = document.createElement("div");
  surface.dataset.quickQuoteSurface = "files";
  surface.innerHTML = '<diffs-container data-lang="ts"></diffs-container>';
  document.body.append(surface);
  const code = surface.firstElementChild!.attachShadow({ mode: "open" });
  code.innerHTML = '<div data-line="1">let count = 3;</div>';
  const selection = window.getSelection()!;
  try {
    copied.length = 0;
    await act(async () => {
      const range = document.createRange();
      range.selectNodeContents(surface);
      selection.removeAllRanges();
      selection.addRange(range);
      document.dispatchEvent(new window.MouseEvent("mouseup", { bubbles: true }));
      await settle();
    });
    assert.deepEqual(copied, ["```ts\nlet count = 3;\n```"]);
    assert.ok(document.querySelector("[data-testid='quick-quote-toolbar']"));
  } finally {
    selection.removeAllRanges();
    surface.remove();
    await act(async () => root.unmount());
  }
});

test("editor text, buttons, and Markdown with its own selection actions never auto-copy", async () => {
  settingsValue = { quickQuoteSurfaces: ["files"] };
  const root = await mount();
  const surface = document.createElement("aside");
  surface.dataset.quickQuoteSurface = "files";
  document.body.appendChild(surface);
  const before = copied.length;
  try {
    for (const tag of ['<div contenteditable="true">Edit</div>', '<button>Open</button>',
      '<div data-markdown-selection-owner="add">Markdown</div>']) {
      surface.innerHTML = tag;
      await act(async () => { selectIn(surface.firstElementChild as HTMLElement); await settle(); });
      assert.equal(Boolean(document.querySelector("[data-testid='quick-quote-toolbar']")), false);
    }
    assert.equal(copied.length, before);
  } finally {
    await act(async () => root.unmount());
    surface.remove();
  }
});

test("a popped-out viewer copies in its own document and never mounts a toolbar in the opener", async () => {
  settingsValue = { quickQuoteSurfaces: ["files"] };
  const frame = document.createElement("iframe");
  document.body.appendChild(frame);
  const child = frame.contentDocument!;
  const view = frame.contentWindow! as Window & typeof globalThis;
  const writes: string[] = [];
  Object.defineProperty(view.navigator, "clipboard", {
    configurable: true, value: { writeText: async (text: string) => writes.push(text) },
  });
  const root = await mount(child);
  try {
    child.body.innerHTML = '<aside data-quick-quote-surface="files">Child text</aside>';
    const selected = child.createRange();
    selected.selectNodeContents(child.querySelector("aside")!);
    selected.getBoundingClientRect = range.getBoundingClientRect;
    child.getSelection()!.addRange(selected);
    await act(async () => {
      child.dispatchEvent(new view.MouseEvent("mouseup", { bubbles: true }));
      await settle();
    });
    assert.deepEqual(writes, ["Child text"]);
    assert.ok(child.querySelector("[data-testid='quick-quote-toolbar']"));
    assert.equal(Boolean(document.querySelector("[data-testid='quick-quote-toolbar']")), false);
    const action = child.querySelector<HTMLButtonElement>("[data-quick-quote-action='quote']")!;
    const previous = quoteEvents.length;
    await act(async () => {
      action.dispatchEvent(new view.MouseEvent("mousedown", { bubbles: true, cancelable: true }));
      action.dispatchEvent(new view.MouseEvent("mouseup", { bubbles: true }));
      action.click();
    });
    await act(async () => { await settle(); });
    assert.equal(quoteEvents.length, previous + 1);
    assert.equal(Boolean(child.querySelector("[data-testid='quick-quote-toolbar']")), false);
    assert.deepEqual(writes, ["Child text"]);
  } finally {
    await act(async () => root.unmount());
    frame.remove();
  }
});
