// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/settingsTextInputs.row2118.test.tsx
// Settings text inputs revert on Escape (specs/settings-text-inputs.md, ledger row 2118).
import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
import { JSDOM } from "jsdom";
import { settingsTextKeyAction, shouldCommitSettingsText } from "../src/settings/settingsTextDraft.js";

test("key actions: Escape reverts, Enter commits, composition and Shift+Enter are ignored", () => {
  assert.equal(settingsTextKeyAction({ key: "Escape" }), "revert");
  assert.equal(settingsTextKeyAction({ key: "Enter" }), "commit");
  assert.equal(settingsTextKeyAction({ key: "Enter", shiftKey: true }), "none");
  assert.equal(settingsTextKeyAction({ key: "Escape", isComposing: true }), "none");
  assert.equal(settingsTextKeyAction({ key: "a" }), "none");
});

test("commit decision: changed, valid and not already handled", () => {
  const base = { normalized: "b", saved: "a", invalid: null, handled: null };
  assert.equal(shouldCommitSettingsText(base), true);
  assert.equal(shouldCommitSettingsText({ ...base, normalized: "a" }), false);
  assert.equal(shouldCommitSettingsText({ ...base, invalid: "bad" }), false);
  assert.equal(shouldCommitSettingsText({ ...base, handled: "b" }), false);
});

const DOM_GLOBALS = [
  "window", "document", "navigator", "HTMLElement", "HTMLInputElement", "HTMLTextAreaElement", "HTMLButtonElement",
  "Node", "Element", "Event", "KeyboardEvent", "MouseEvent", "FocusEvent", "CustomEvent", "getComputedStyle",
  "requestAnimationFrame", "cancelAnimationFrame", "MutationObserver", "ResizeObserver", "customElements",
  "SVGElement", "DocumentFragment", "ShadowRoot", "CSSStyleSheet", "localStorage", "sessionStorage", "matchMedia",
  "IS_REACT_ACT_ENVIRONMENT",
] as const;

async function withDom(run: (dom: JSDOM, render: (element: unknown) => Promise<void>, container: HTMLElement) => Promise<void>) {
  const dom = new JSDOM("<!doctype html><div id='root'></div>", { url: "http://localhost", pretendToBeVisual: true });
  const win = dom.window as unknown as Record<string, unknown>;
  if (!win.matchMedia) {
    win.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
  }
  if (!win.ResizeObserver) {
    win.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
  }
  const prior = new Map(DOM_GLOBALS.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  for (const name of DOM_GLOBALS) {
    const value =
      name === "IS_REACT_ACT_ENVIRONMENT"
        ? true
        : typeof win[name] === "function" && /^[a-z]/u.test(name)
          ? (win[name] as (...args: unknown[]) => unknown).bind(dom.window)
          : win[name];
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  }
  const { createRoot } = await import("react-dom/client");
  const { OrvletIntlProvider } = await import("../src/i18n/IntlProvider.tsx");
  const container = dom.window.document.getElementById("root")!;
  const root = createRoot(container);
  try {
    await run(
      dom,
      async (element) => {
        await act(async () => root.render(createElement(OrvletIntlProvider, null, element as never)));
      },
      container,
    );
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    for (const [name, descriptor] of prior) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete (globalThis as Record<string, unknown>)[name];
    }
  }
}

function setValue(dom: JSDOM, input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")!.set!;
  setter.call(input, value);
  input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
}

test("rows: Escape reverts and is consumed; Enter then blur saves once; blur saves; unchanged and blank-invalid do nothing", async () => {
  const { InlineSavedTextRow } = await import("../src/settings/InlineSavedTextRow.tsx");
  await withDom(async (dom, render, container) => {
    const saves: string[] = [];
    let saved = "alpha";
    const element = () =>
      createElement(InlineSavedTextRow, {
        label: "Field",
        description: "d",
        value: saved,
        onSave: async (next: string) => {
          saves.push(next);
          saved = next;
        },
      });
    await render(element());
    const input = container.querySelector("input") as HTMLInputElement;
    const escapeReachedWindow: string[] = [];
    dom.window.addEventListener("keydown", (event) => escapeReachedWindow.push((event as KeyboardEvent).key));

    await act(async () => setValue(dom, input, "beta"));
    assert.equal(input.value, "beta");
    await act(async () => {
      input.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    assert.equal(input.value, "alpha", "Escape restores the saved value");
    assert.deepEqual(saves, []);
    assert.deepEqual(escapeReachedWindow, [], "Escape does not travel past the field");

    // Unchanged blur saves nothing.
    await act(async () => {
      input.dispatchEvent(new dom.window.FocusEvent("focusout", { bubbles: true }));
    });
    assert.deepEqual(saves, []);

    // Enter saves once; the following blur does not save again.
    await act(async () => setValue(dom, input, "gamma"));
    await act(async () => {
      input.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    await act(async () => {
      input.dispatchEvent(new dom.window.FocusEvent("focusout", { bubbles: true }));
    });
    assert.deepEqual(saves, ["gamma"]);
    await render(element());

    // Blur alone saves a changed value.
    await act(async () => setValue(dom, input, "delta"));
    await act(async () => {
      input.dispatchEvent(new dom.window.FocusEvent("focusout", { bubbles: true }));
    });
    assert.deepEqual(saves, ["gamma", "delta"]);
  });
});

test("every other Settings text field reverts to its focus value on Escape and the key is consumed before a dialog sees it", async () => {
  const { installSettingsEscapeRevert, isRevertableTextField } = await import("../src/settings/settingsEscapeRevert.ts");
  const { JSDOM: Dom } = await import("jsdom");
  const dom = new Dom(
    `<!doctype html><main id="main"><input id="a" value="saved"><textarea id="t">lines</textarea><input id="chk" type="checkbox"><input id="ro" value="x" readonly></main>
     <div id="outside"><input id="out" value="o"></div><div role="dialog"><input id="dlg" value="d"></div>`,
  );
  const doc = dom.window.document;
  const main = doc.getElementById("main")!;
  const uninstall = installSettingsEscapeRevert(doc, (field) => main.contains(field) || Boolean(field.closest('[role="dialog"]')));
  const dialogSaw: string[] = [];
  doc.addEventListener("keydown", (event) => dialogSaw.push(event.key), true); // registered after, like a Radix dialog
  const type = (id: string, value: string) => {
    const element = doc.getElementById(id) as HTMLInputElement;
    element.dispatchEvent(new dom.window.FocusEvent("focusin", { bubbles: true }));
    const prototype = Object.getPrototypeOf(element) as object;
    Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(element, value);
    return element;
  };
  const escape = (element: Element, init: Record<string, unknown> = {}) => {
    const event = new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true, ...init });
    element.dispatchEvent(event);
    return event;
  };
  const inputs: string[] = [];
  doc.addEventListener("input", (event) => inputs.push((event.target as HTMLElement).id));

  const a = type("a", "edited");
  const event = escape(a);
  assert.equal(a.value, "saved");
  assert.ok(event.defaultPrevented);
  assert.deepEqual(inputs, ["a"], "an input event lets controlled components follow the revert");
  assert.deepEqual(dialogSaw, [], "a listener registered later never sees the Escape");

  const t = type("t", "more lines");
  escape(t);
  assert.equal(t.value, "lines");

  // Inside a dialog the field reverts too; outside Settings nothing is touched.
  const dlg = type("dlg", "changed");
  escape(dlg);
  assert.equal(dlg.value, "d");
  const out = type("out", "changed");
  escape(out);
  assert.equal(out.value, "changed");
  assert.deepEqual(dialogSaw, ["Escape"], "out-of-scope Escape passes through untouched");

  // IME composition, modifiers, read-only and non-text controls are left alone.
  const b = type("a", "again");
  escape(b, { isComposing: true });
  assert.equal(b.value, "again");
  escape(b, { shiftKey: true });
  assert.equal(b.value, "again");
  assert.equal(isRevertableTextField(doc.getElementById("chk")), false);
  assert.equal(isRevertableTextField(doc.getElementById("ro")), false);
  assert.equal(isRevertableTextField(null), false);

  uninstall();
  const afterUninstall = type("a", "late");
  escape(afterUninstall);
  assert.equal(afterUninstall.value, "late");
});

test("Settings capture delegates Escape to the latest saved value after a repair", async () => {
  const { InlineSavedTextRow } = await import("../src/settings/InlineSavedTextRow.tsx");
  const { SavedTextSettingRow } = await import("../src/settings/SettingsFormRows.tsx");
  const { installSettingsEscapeRevert } = await import("../src/settings/settingsEscapeRevert.js");
  await withDom(async (dom, render, container) => {
    const uninstall = installSettingsEscapeRevert(dom.window.document, (field) => container.contains(field));
    try {
      for (const Row of [InlineSavedTextRow, SavedTextSettingRow]) {
        const saves: string[] = [];
        const draw = (value: string) => render(createElement(Row, {
          label: "Value", description: "Test", value,
          onSave: async (text: string) => {
            saves.push(text);
            throw new Error("No write");
          },
        }));
        await draw("before");
        const input = container.querySelector("input")!;
        await act(async () => input.focus());
        await act(async () => setValue(dom, input, "unsaved"));
        const press = (key: string) => input.dispatchEvent(new dom.window.KeyboardEvent("keydown", {
          key, bubbles: true, cancelable: true,
        }));
        await act(async () => { press("Enter"); });
        assert.ok(container.querySelector('[role="alert"]'));
        await draw("repaired");
        assert.equal(input.value, "unsaved");
        await act(async () => { assert.equal(press("Escape"), false); });
        assert.equal(input.value, "repaired");
        assert.equal(container.querySelector('[role="alert"]'), null);
        await act(async () => input.blur());
        assert.deepEqual(saves, ["unsaved"]);
      }
    } finally {
      uninstall();
    }
  });
});
