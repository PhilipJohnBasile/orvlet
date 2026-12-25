// Mounts the Git Graph dialog in JSDOM with a real Git service (specs/git-graph-filter.md). Shared by
// the Git Graph behavior tests; the service decides what Git and gh run.
import assert from "node:assert/strict";
import { act, createElement, type ReactElement } from "react";
import { JSDOM } from "jsdom";
import type { IGitService, IServiceAccessor } from "@orvlet/services";

const DOM_GLOBALS = [
  "window",
  "document",
  "navigator",
  "HTMLElement",
  "HTMLInputElement",
  "HTMLSelectElement",
  "HTMLTextAreaElement",
  "HTMLButtonElement",
  "DocumentFragment",
  "Node",
  "NodeFilter",
  "Element",
  "Event",
  "FocusEvent",
  "MouseEvent",
  "PointerEvent",
  "KeyboardEvent",
  "CustomEvent",
  "MutationObserver",
  "getComputedStyle",
  "requestAnimationFrame",
  "cancelAnimationFrame",
  "IS_REACT_ACT_ENVIRONMENT",
  "ResizeObserver",
  "customElements",
];

/** JSDOM has no layout; Radix only needs the observer to exist. */
class NoLayoutResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

export async function mountGitGraph(gitService: IGitService, workspacePath: string, workspaceIdentity?: string) {
  return await mountWithGitService(gitService, async () => {
    const { GitGraphDialog } = await import("../src/git-graph/GitGraphDialog.js");
    return createElement(GitGraphDialog, { open: true, workspacePath, workspaceIdentity, onOpenChange: () => {} });
  });
}

/** Mounts any element with `gitService` in the service context (the element is created after the DOM exists). */
export async function mountWithGitService(
  gitService: IGitService,
  element: () => Promise<ReactElement>,
  /** Further services (for example a settings service) and a platform for hooks that need one. */
  extra?: { services?: Record<string, unknown>; platform?: Record<string, unknown> },
) {
  const dom = new JSDOM("<!doctype html><div id='root'></div>", {
    url: "http://localhost",
    pretendToBeVisual: true,
  });
  const prior = new Map(DOM_GLOBALS.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  for (const name of DOM_GLOBALS) {
    let value =
      name === "IS_REACT_ACT_ENVIRONMENT"
        ? true
        : name === "ResizeObserver"
          ? NoLayoutResizeObserver
          : (dom.window as unknown as Record<string, unknown>)[name];
    if (["getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame"].includes(name))
      value = (value as (...args: unknown[]) => unknown).bind(dom.window);
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  }
  const { createRoot } = await import("react-dom/client");
  const { ServiceProvider } = await import("../src/hooks/useServices.js");
  const { OrvletIntlProvider } = await import("../src/i18n/IntlProvider.js");
  const { useConfirmDialogStore } = await import("../src/store/confirmDialogStore.js");
  const root = createRoot(dom.window.document.getElementById("root")!);
  const body = () => dom.window.document.body;
  const text = () => body().textContent ?? "";
  const settle = async (predicate: () => boolean, label: string) => {
    // Real Git work is slow here (a one-commit restack through the hardened provider measures
    // ~4.5 s end to end), so the budget is ~15 s, not the 3 s a 300-iteration loop allowed.
    for (let i = 0; i < 1500; i++) {
      if (predicate()) return;
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
    }
    assert.fail(`${label}: ${text().slice(0, 2000)}`);
  };
  const button = (label: string) =>
    [...body().querySelectorAll("button")].find((entry) => entry.textContent?.trim() === label && !entry.disabled);
  const click = async (label: string) => {
    await settle(() => Boolean(button(label)), `button ${label}`);
    await act(async () => button(label)!.click());
  };
  const clickElement = async (element: Element) => {
    await act(async () => (element as HTMLElement).click());
  };
  const setValue = async (element: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement, value: string) => {
    const prototype =
      element instanceof dom.window.HTMLSelectElement
        ? dom.window.HTMLSelectElement.prototype
        : element instanceof dom.window.HTMLTextAreaElement
          ? dom.window.HTMLTextAreaElement.prototype
          : dom.window.HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(element, value);
    await act(async () => {
      element.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
      element.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    });
  };
  /** Picks a Radix Select option by visible label (native <select> APIs no longer exist). */
  const chooseSelect = async (trigger: Element, label: string) => {
    dom.window.HTMLElement.prototype.scrollIntoView = () => {};
    await act(async () =>
      (trigger as HTMLElement).dispatchEvent(
        new dom.window.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }),
      ),
    );
    const option = [...dom.window.document.querySelectorAll<HTMLElement>('[role="option"]')].find(
      (candidate) => candidate.textContent?.trim() === label,
    );
    assert.ok(option, `option ${label} is offered`);
    await act(async () => option.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })));
  };
  const input = (label: string) => body().querySelector(`input[aria-label="${label}"]`) as HTMLInputElement;
  const graphSubjects = () =>
    [...body().querySelectorAll("section button span.truncate.text-ui-base.text-foreground")].map((entry) => entry.textContent);
  const confirmNext = async (testId: string) => {
    await settle(() => useConfirmDialogStore.getState().pendingRequest?.testId === testId, testId);
    await act(async () => useConfirmDialogStore.getState().settleConfirmation(true));
  };
  const { PlatformProvider } = await import("../src/hooks/usePlatform.js");
  const { TabStoreProvider } = await import("../src/store/TabStoreProvider.js");
  const content = createElement(OrvletIntlProvider, null, createElement(TabStoreProvider, { children: await element() }));
  await act(async () =>
    root.render(
      createElement(ServiceProvider, {
        services: { gitService, ...extra?.services } as unknown as IServiceAccessor,
        children: extra?.platform
          ? createElement(PlatformProvider, { platform: extra.platform as never, children: content })
          : content,
      }),
    ),
  );
  const unmount = async () => {
    // Let replies of the last Host requests arrive while the tree and the DOM globals still exist.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 150));
    });
    await act(async () => root.unmount());
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    dom.window.close();
    for (const name of DOM_GLOBALS) {
      const descriptor = prior.get(name);
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
  };
  return { dom, body, text, settle, button, click, clickElement, setValue, chooseSelect, input, graphSubjects, confirmNext, unmount };
}
