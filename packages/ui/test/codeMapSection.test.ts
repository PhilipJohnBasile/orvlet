// specs/code-map.md, "Interface: Settings → Code map": the actual CodeMapSection with a real code map
// service (real Tree-sitter parsing and persisted index) in JSDOM: build, counts, freshness, map and
// symbol preview, deletion with confirmation, and the remote-project refusal.
// Run from packages/ui with: pnpm exec tsx --test test/codeMapSection.test.ts
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createElement, act } from "react";
import { JSDOM } from "jsdom";
import type { IServiceAccessor } from "@orvlet/services";
import { createCodeMapService } from "../../services/src/code-map/codeMapService.js";
import { createCodeMapStore } from "../../services/src/code-map/codeMapStore.js";

test("actual CodeMapSection builds, previews, checks freshness and deletes a real code map", async () => {
  const directory = await mkdtemp(join(tmpdir(), "orvlet-code-map-dom-"));
  const project = join(directory, "project");
  await mkdir(join(project, "src"), { recursive: true });
  await writeFile(
    join(project, "src", "store.ts"),
    "export class Store {\n  get(key: string): string {\n    return key;\n  }\n}\nexport function createStore(): Store {\n  return new Store();\n}\n",
  );
  await writeFile(
    join(project, "src", "app.ts"),
    'import { createStore } from "./store.js";\nexport function main(): void {\n  createStore().get("<script>window.BAD=true</script>");\n}\n',
  );
  const service = createCodeMapService({ store: createCodeMapStore(join(directory, "data")) });
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", {
    url: "http://localhost",
    pretendToBeVisual: true,
  });
  const names = [
    "window",
    "document",
    "navigator",
    "customElements",
    "HTMLElement",
    "HTMLTextAreaElement",
    "HTMLInputElement",
    "HTMLButtonElement",
    "DocumentFragment",
    "Node",
    "NodeFilter",
    "Element",
    "Event",
    "KeyboardEvent",
    "CustomEvent",
    "MutationObserver",
    "getComputedStyle",
    "requestAnimationFrame",
    "cancelAnimationFrame",
    "IS_REACT_ACT_ENVIRONMENT",
  ];
  const prior = new Map(names.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  for (const name of names) {
    let value = name === "IS_REACT_ACT_ENVIRONMENT" ? true : (dom.window as unknown as Record<string, unknown>)[name];
    if (["getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame"].includes(name))
      value = (value as (...args: unknown[]) => unknown).bind(dom.window);
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  }
  const { createRoot } = await import("react-dom/client");
  const { ServiceProvider } = await import("../src/hooks/useServices.js");
  const { CodeMapSection } = await import("../src/settings/code-map/CodeMapSection.js");
  const root = createRoot(dom.window.document.getElementById("root")!);
  const text = () => dom.window.document.body.textContent ?? "";
  // A deadline rather than a step count: the parsing worker starts slowly when the machine is busy.
  const settle = async (predicate: () => boolean, label: string) => {
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      if (predicate()) return;
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
    }
    assert.fail(`${label}: ${text()}`);
  };
  const click = async (label: string) => {
    const button = [...dom.window.document.querySelectorAll("button")].find(
      (entry) => entry.textContent?.trim() === label && !entry.disabled,
    );
    assert.ok(button, `Button ${label}`);
    await act(async () => button.click());
  };
  const render = (props: Record<string, unknown>) =>
    act(async () =>
      root.render(
        createElement(ServiceProvider, {
          services: { codeMapService: service } as IServiceAccessor,
          children: createElement(CodeMapSection, props),
        }),
      ),
    );
  try {
    await render({ workspacePath: project, workspacePurpose: "project" });
    await settle(() => text().includes("Not built"), "initial status");
    await click("Build code map");
    await settle(() => /Built .*2 files \(TypeScript 2\), 4 definitions/u.test(text()), "built status");

    await click("Check freshness");
    await settle(() => text().includes("Up to date with the project files."), "fresh");
    await writeFile(join(project, "src", "extra.ts"), "export const extra = 1;\n");
    await click("Check freshness");
    await settle(() => text().includes("1 added, 0 changed and 0 removed files"), "stale");
    await click("Refresh");
    await settle(() => /3 files \(TypeScript 3\)/u.test(text()), "refreshed");

    await click("Show map");
    await settle(() => Boolean(dom.window.document.querySelector('[data-testid="code-map-preview-text"]')), "map");
    const mapText = dom.window.document.querySelector('[data-testid="code-map-preview-text"]')!.textContent!;
    assert.match(mapText, /src\/store\.ts:\n│export class Store \{/u);
    await click("Symbols");
    const input = dom.window.document.querySelector('input[aria-label="Symbol to look up"]') as HTMLInputElement;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")!.set!;
      setter.call(input, "crStore");
      input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    });
    await click("Look up");
    await settle(() => text().includes("function createStore — src/store.ts, lines 6–8"), "symbols");
    assert.equal(dom.window.document.querySelectorAll('[data-testid="settings-code-map"] script').length, 0);

    await click("Delete");
    await settle(() => text().includes("Delete this project’s code map?"), "confirmation");
    const confirm = [...dom.window.document.querySelectorAll("button")].filter((entry) => entry.textContent?.trim() === "Delete").at(-1)!;
    await act(async () => confirm.click());
    await settle(() => text().includes("Not built"), "deleted");

    await render({ workspacePath: project, workspaceIdentity: "remote:ssh:host:22:me:/project", workspacePurpose: "project" });
    await settle(() => text().includes("Code maps for remote projects are not supported."), "remote");
    assert.ok(![...dom.window.document.querySelectorAll("button")].some((entry) => entry.textContent?.trim() === "Build code map"));
  } finally {
    await act(async () => root.unmount());
    service.disposeAll();
    for (const [name, descriptor] of prior) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete (globalThis as Record<string, unknown>)[name];
    }
    await rm(directory, { recursive: true, force: true });
  }
});
