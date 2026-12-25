// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/gitTagActions.row1641.test.ts
// specs/git-tags.md (ledger row 1641): the rendered commit detail's tag actions. Create tags the
// commit's full id (annotated with a message, lightweight without), a refusal shows in place, delete
// asks first and does nothing when cancelled, push lists remotes and pushes only the chosen tag.
import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
import { JSDOM } from "jsdom";

const DOM_GLOBALS = ["window", "document", "navigator", "HTMLElement", "HTMLButtonElement", "HTMLInputElement", "HTMLSelectElement", "HTMLTextAreaElement", "Node", "Element", "DocumentFragment", "NodeFilter", "Event", "CustomEvent", "KeyboardEvent", "MouseEvent", "PointerEvent", "FocusEvent", "MutationObserver", "customElements", "IS_REACT_ACT_ENVIRONMENT"] as const;
class InertObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
  takeRecords() {
    return [];
  }
}
const matchMedia = (query: string) => ({
  matches: false,
  media: query,
  onchange: null,
  addListener() {},
  removeListener() {},
  addEventListener() {},
  removeEventListener() {},
  dispatchEvent: () => false,
});
const HASH = "c".repeat(40);

async function withDom(run: (render: (element: unknown) => Promise<void>, container: HTMLElement) => Promise<void>) {
  const dom = new JSDOM("<!doctype html><div id='root'></div>", { url: "http://localhost", pretendToBeVisual: true });
  const prior = new Map(DOM_GLOBALS.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  for (const name of DOM_GLOBALS) {
    Object.defineProperty(globalThis, name, {
      configurable: true,
      writable: true,
      value: name === "IS_REACT_ACT_ENVIRONMENT" ? true : (dom.window as unknown as Record<string, unknown>)[name],
    });
  }
  for (const [name, value] of [["ResizeObserver", InertObserver], ["IntersectionObserver", InertObserver], ["matchMedia", matchMedia]] as const) {
    if (!(dom.window as unknown as Record<string, unknown>)[name]) (dom.window as unknown as Record<string, unknown>)[name] = value;
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  }
  Object.defineProperty(globalThis, "requestAnimationFrame", { configurable: true, writable: true, value: (dom.window.requestAnimationFrame ?? ((cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0))).bind(dom.window) });
  Object.defineProperty(globalThis, "cancelAnimationFrame", { configurable: true, writable: true, value: (dom.window.cancelAnimationFrame ?? ((id: number) => clearTimeout(id))).bind(dom.window) });
  Object.defineProperty(globalThis, "getComputedStyle", { configurable: true, writable: true, value: dom.window.getComputedStyle.bind(dom.window) });
  if (!dom.window.Element.prototype.hasPointerCapture) dom.window.Element.prototype.hasPointerCapture = () => false;
  if (!dom.window.Element.prototype.setPointerCapture) dom.window.Element.prototype.setPointerCapture = () => {};
  if (!dom.window.Element.prototype.releasePointerCapture) dom.window.Element.prototype.releasePointerCapture = () => {};
  const { createRoot } = await import("react-dom/client");
  const { OrvletIntlProvider } = await import("../src/i18n/IntlProvider.tsx");
  const container = document.getElementById("root")!;
  const root = createRoot(container);
  try {
    await run(async (element) => {
      await act(async () => root.render(createElement(OrvletIntlProvider, null, element as never)));
    }, container);
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    for (const [name, descriptor] of prior) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
  }
}

async function click(container: HTMLElement, selector: string) {
  const element = container.querySelector<HTMLElement>(selector);
  assert.ok(element, `element ${selector}`);
  await act(async () => {
    element.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
  });
}

async function type(container: HTMLElement, selector: string, value: string) {
  const element = container.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector);
  assert.ok(element, `field ${selector}`);
  const prototype = element instanceof window.HTMLTextAreaElement ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
  await act(async () => {
    Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(element, value);
    element.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
}

async function submit(container: HTMLElement) {
  const form = container.querySelector("[data-testid='git-tag-create-form']");
  assert.ok(form);
  await act(async () => {
    form.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
  });
  await act(async () => await new Promise((resolve) => setTimeout(resolve, 0)));
}

function fakeOperations() {
  const calls: Array<[string, ...unknown[]]> = [];
  let refuse: string | null = null;
  return {
    calls,
    refuseNext(message: string) {
      refuse = message;
    },
    operations: {
      create: async (input: { name: string; commitId: string; message?: string }) => {
        calls.push(["create", input]);
        if (refuse) {
          const message = refuse;
          refuse = null;
          throw new Error(message);
        }
        return { annotated: Boolean(input.message) };
      },
      remove: async (name: string) => calls.push(["remove", name]),
      push: async (name: string, remote: string) => calls.push(["push", name, remote]),
      listRemotes: async () => ["origin", "backup"],
      changed: () => calls.push(["changed"]),
    },
  };
}

test("Create tag sends the commit's full id; a message makes it annotated; refusals show in place", async () => {
  const fake = fakeOperations();
  const commit = { hash: HASH, parents: [], authorName: "A", authoredAtMs: Date.now(), subject: "Older", refs: [] };
  await withDom(async (render, container) => {
    const { GitGraphCommitDetail } = await import("../src/git-graph/GitGraphCommitDetail.tsx");
    await render(createElement(GitGraphCommitDetail, { commit, tagOperations: fake.operations }));
    await click(container, "[data-testid='git-tag-create-open']");
    await type(container, "[data-testid='git-tag-name']", "v1.0.0");
    await type(container, "[data-testid='git-tag-message']", "First release");
    await submit(container);
    assert.deepEqual(fake.calls[0], ["create", { name: "v1.0.0", commitId: HASH, message: "First release" }]);
    assert.deepEqual(fake.calls[1], ["changed"]);
    assert.match(container.textContent ?? "", /Created annotated tag v1\.0\.0\. It was not pushed\./u);

    fake.refuseNext("A tag named v1.0.0 already exists.");
    await click(container, "[data-testid='git-tag-create-open']");
    await type(container, "[data-testid='git-tag-name']", "v1.0.0");
    await submit(container);
    assert.deepEqual(fake.calls[2], ["create", { name: "v1.0.0", commitId: HASH }], "no message: lightweight");
    assert.equal(container.querySelector("[data-git-tag-error]")?.textContent, "A tag named v1.0.0 already exists.");
    assert.equal(fake.calls.length, 3, "a refusal does not reload the graph");
  });
});

test("Delete asks first and is local only; Push lists remotes and pushes the chosen tag", async () => {
  const fake = fakeOperations();
  const commit = {
    hash: HASH,
    parents: [],
    authorName: "A",
    authoredAtMs: Date.now(),
    subject: "Tagged",
    refs: [{ name: "v2", kind: "tag" as const }],
  };
  await withDom(async (render, container) => {
    const { GitGraphCommitDetail } = await import("../src/git-graph/GitGraphCommitDetail.tsx");
    const { useConfirmDialogStore } = await import("../src/store/confirmDialogStore.ts");
    await render(createElement(GitGraphCommitDetail, { commit, tagOperations: fake.operations }));
    await click(container, "[data-testid='git-tag-delete-v2']");
    const pending = useConfirmDialogStore.getState().pendingRequest;
    assert.equal(pending?.title, "Delete tag v2?");
    assert.match(pending?.description ?? "", /Remotes are not changed/u);
    assert.equal(pending?.confirmVariant, "destructive");
    await act(async () => useConfirmDialogStore.getState().settleConfirmation(false));
    assert.deepEqual(fake.calls, [], "cancel deletes nothing");

    await click(container, "[data-testid='git-tag-delete-v2']");
    await act(async () => useConfirmDialogStore.getState().settleConfirmation(true));
    await act(async () => await new Promise((resolve) => setTimeout(resolve, 0)));
    assert.deepEqual(fake.calls, [["remove", "v2"], ["changed"]]);

    await click(container, "[data-testid='git-tag-push-v2']");
    await act(async () => await new Promise((resolve) => setTimeout(resolve, 0)));
    const select = container.querySelector<HTMLButtonElement>("[data-testid='git-tag-push-remote']");
    assert.ok(select);
    window.HTMLElement.prototype.scrollIntoView = () => {};
    await act(async () => {
      select.focus();
      select.dispatchEvent(new window.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    assert.deepEqual(
      [...document.querySelectorAll<HTMLElement>('[role="option"]')].map((option) => option.textContent?.trim()),
      ["origin", "backup"],
    );
    const backupOption = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(
      (option) => option.textContent?.trim() === "backup",
    )!;
    await act(async () => backupOption.dispatchEvent(new window.MouseEvent("click", { bubbles: true })));
    await click(container, "[data-testid='git-tag-push-submit']");
    await act(async () => await new Promise((resolve) => setTimeout(resolve, 0)));
    assert.deepEqual(fake.calls.at(-1), ["push", "v2", "backup"]);
    assert.match(container.textContent ?? "", /Pushed tag v2 to backup\./u);
  });
});
