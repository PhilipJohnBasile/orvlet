// specs/knowledge-collections.md, "Per-project search settings": the actual form with a real
// knowledge service in JSDOM reads the project's settings and saves new ones.
// Run from packages/ui with: pnpm exec tsx --test test/knowledgeRetrievalSettingsForm.test.ts
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createElement, act } from "react";
import { createRoot } from "react-dom/client";
import { createKnowledgeService } from "../../services/src/knowledge/knowledgeService.js";
import { createKnowledgeStore } from "../../services/src/knowledge/knowledgeStore.js";
import { KnowledgeRetrievalSettingsForm } from "../src/settings/knowledge/KnowledgeRetrievalSettingsForm.js";

test("the search settings form reads and saves the project's settings", async () => {
  const directory = await mkdtemp(join(tmpdir(), "orvlet-kr-dom-"));
  const service = createKnowledgeService({
    store: createKnowledgeStore(join(directory, "data")),
    credentials: { load: async () => null, save: async () => {}, delete: async () => {} },
    fetch: (async () => {
      throw new Error("No network");
    }) as typeof fetch,
    resolvePdfExtractor: async () => undefined,
  });
  const workspace = { workspacePath: directory };
  await service.setRetrievalSettings({ workspace, settings: { topN: 4, minSimilarity: 0.25, mode: "keyword" } });
  const root = createRoot(testDom.window.document.getElementById("root")!);
  const input = (label: string) => testDom.window.document.querySelector(`input[aria-label="${label}"]`) as HTMLInputElement;
  const settle = async (predicate: () => boolean, label: string) => {
    for (let i = 0; i < 100; i++) {
      if (predicate()) return;
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
    }
    assert.fail(`${label}: ${testDom.window.document.body.textContent}`);
  };
  try {
    await act(async () => root.render(createElement(KnowledgeRetrievalSettingsForm, { service, workspace })));
    await settle(() => input("Results per search")?.value === "4", "loaded");
    assert.equal(input("Minimum similarity").value, "0.25");
    assert.match(testDom.window.document.body.textContent ?? "", /Keywords only/u);
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(testDom.window.HTMLInputElement.prototype, "value")!.set!;
      setter.call(input("Results per search"), "9");
      input("Results per search").dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
    });
    const save = [...testDom.window.document.querySelectorAll("button")].find((button) => button.textContent?.trim() === "Save")!;
    assert.equal(save.disabled, false);
    await act(async () => save.click());
    let saved = await service.getRetrievalSettings({ workspace });
    for (let i = 0; i < 100 && saved.topN !== 9; i++) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
      saved = await service.getRetrievalSettings({ workspace });
    }
    assert.deepEqual(saved, { topN: 9, minSimilarity: 0.25, mode: "keyword", metric: "cosine" });
  } finally {
    await act(async () => root.unmount());
    service.disposeAll();
    await rm(directory, { recursive: true, force: true });
  }
});
