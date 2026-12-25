import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createElement, act } from "react";
import { JSDOM } from "jsdom";
import type { IServiceAccessor } from "@orvlet/services";
import type { IPlatformService } from "@orvlet/shared";
import { createKnowledgeService } from "../../services/src/knowledge/knowledgeService.js";
import { createKnowledgeStore } from "../../services/src/knowledge/knowledgeStore.js";

test("actual KnowledgeSection inspects a real persisted index, paginates, invalidates and reopens", async () => {
  const directory = await mkdtemp(join(tmpdir(), "orvlet-knowledge-dom-"));
  const path = join(directory, "manual.md");
  const source = [
    "# Literal heading",
    ...Array.from(
      { length: 800 },
      (_, i) => `Line ${i} <script>window.BAD=true</script> ${"content ".repeat(12)}`,
    ),
  ].join("\n");
  await writeFile(path, source);
  const store = createKnowledgeStore(join(directory, "index"));
  const service = createKnowledgeService({
    store,
    credentials: { load: async () => null, save: async () => {}, delete: async () => {} },
    fetch: (async () => {
      throw new Error("No network");
    }) as typeof fetch,
    resolvePdfExtractor: async () => undefined,
  });
  const workspace = { workspacePath: directory };
  const collection = await service.createCollection({
    name: "Real collection",
    description: "",
    scope: "workspace",
    workspace,
  });
  await service.addSources({ id: collection.id, paths: [path] });
  await service.whenIdle();
  const index = (await store.readIndex(collection.id))!;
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
    "HTMLInputElement",
    "HTMLTextAreaElement",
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
  const prior = new Map(
    names.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]),
  );
  for (const name of names) {
    let value =
      name === "IS_REACT_ACT_ENVIRONMENT"
        ? true
        : (dom.window as unknown as Record<string, unknown>)[name];
    if (["getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame"].includes(name))
      value = (value as (...args: unknown[]) => unknown).bind(dom.window);
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  }
  const { createRoot } = await import("react-dom/client");
  const { ServiceProvider } = await import("../src/hooks/useServices.js");
  const { PlatformProvider } = await import("../src/hooks/usePlatform.js");
  const { KnowledgeSection } = await import("../src/settings/knowledge/KnowledgeSection.js");
  const root = createRoot(dom.window.document.getElementById("root")!);
  const settle = async (predicate: () => boolean, label: string) => {
    for (let i = 0; i < 100; i++) {
      if (predicate()) return;
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
    }
    assert.fail(`${label}: ${dom.window.document.body.textContent}`);
  };
  const click = async (label: string) => {
    const button = [...dom.window.document.querySelectorAll("button")].find(
      (entry) => entry.textContent?.trim() === label && !entry.disabled,
    );
    assert.ok(button, `Button ${label}`);
    await act(async () => button.click());
  };
  try {
    await act(async () =>
      root.render(
        createElement(ServiceProvider, {
          services: { knowledgeService: service } as IServiceAccessor,
          children: createElement(PlatformProvider, {
            platform: { canSelectFilePath: false } as IPlatformService,
            children: createElement(KnowledgeSection, {
              workspacePath: directory,
              workspacePurpose: "project",
            }),
          }),
        }),
      ),
    );
    await settle(
      () => Boolean(dom.window.document.querySelector('[data-testid="knowledge-collection"]')),
      "collection listing",
    );
    await click("Inspect passages");
    await settle(() => dom.window.document.body.textContent!.includes("1–1 of 1"), "file listing");
    await click("Relationships");
    await settle(
      () => Boolean(dom.window.document.querySelector('[data-testid="knowledge-relationships"]')),
      "relationship graph",
    );
    assert.match(dom.window.document.body.textContent!, /Source and file|File source/);
    assert.match(dom.window.document.body.textContent!, /Collection snapshot completed/);
    assert.equal(dom.window.document.querySelectorAll("time").length >= 1, true);
    await click(path);
    await settle(
      () => Boolean(dom.window.document.querySelector('[aria-label="Document order"]')),
      "document relationships",
    );
    await click("Next");
    await settle(
      () => Boolean(dom.window.document.querySelector('[aria-label="Relationship passage 21"]')),
      "relationship page 2",
    );
    await click("← Passage 20");
    await settle(
      () => Boolean(dom.window.document.querySelector('[aria-label="Passage 20"]')),
      "neighbor passage navigation",
    );
    assert.equal(
      dom.window.document.querySelector('[data-testid="knowledge-chunk-text"]')!.textContent,
      index.files[0]!.chunks[19]!.text,
    );
    await click("Back to files");
    await settle(
      () => dom.window.document.body.textContent!.includes("1–1 of 1"),
      "files after relationship navigation",
    );
    await click(path);
    await settle(
      () =>
        dom.window.document.querySelectorAll('[data-testid="knowledge-chunk-text"]').length === 20,
      "chunk page",
    );
    assert.equal(
      dom.window.document.querySelector('[data-testid="knowledge-chunk-text"]')!.textContent,
      index.files[0]!.chunks[0]!.text,
    );
    assert.equal(
      dom.window.document.querySelectorAll('[data-testid="knowledge-inspector"] script').length,
      0,
    );
    assert.match(dom.window.document.body.textContent!, /Heading: Literal heading/);
    assert.match(dom.window.document.body.textContent!, /Indexed SHA-256:/);
    await click("Next");
    await settle(
      () =>
        dom.window.document.querySelector("article")?.getAttribute("aria-label") === "Passage 21",
      "second page",
    );
    await act(async () => service.updateCollection({ id: collection.id, description: "changed" }));
    await settle(
      () => dom.window.document.body.textContent!.includes("collection or index changed"),
      "stale state",
    );
    assert.equal(
      dom.window.document.querySelectorAll('[data-testid="knowledge-chunk-text"]').length,
      0,
    );
    await click("Refresh index view");
    await settle(() => dom.window.document.body.textContent!.includes("1–1 of 1"), "refresh");
    await act(async () =>
      (
        dom.window.document.querySelector('[data-slot="dialog-close"]') as HTMLButtonElement
      ).click(),
    );
    await click("Inspect passages");
    await settle(
      () => dom.window.document.body.textContent!.includes("1–1 of 1"),
      "reopened index",
    );
    await act(async () => service.removeSource({ id: collection.id, path }));
    await act(async () => service.whenIdle());
    await settle(
      () => dom.window.document.body.textContent!.includes("collection or index changed"),
      "removed source stale",
    );
    await click("Refresh index view");
    await settle(
      () => dom.window.document.body.textContent!.includes("No indexed files match"),
      "empty after removal",
    );
    assert.equal(await readFile(path, "utf8"), source);
  } finally {
    await act(async () => root.unmount());
    // Radix restores focus on a deferred timer; retain this document's Event class until it settles.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    service.disposeAll();
    dom.window.close();
    for (const name of names) {
      const descriptor = prior.get(name);
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
    await rm(directory, { recursive: true, force: true });
  }
});
