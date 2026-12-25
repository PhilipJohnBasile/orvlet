// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/crossEditorImportPanel.test.tsx
// Plugins page surfaces for rows 1610/1612 (specs/cross-editor-compatibility.md): the import
// panel reports per item before saving anything, and the starter catalog renders bundled
// content with suggested sources labeled not loaded (Add is the only network operation).
import "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { ContextualClipInput } from "@orvlet/shared";
import { listBundledStarterCatalog } from "@orvlet/shared/cross-editor-catalog";
import { BundledStarterCatalogSectionView } from "../src/settings/BundledStarterCatalogSection.js";
import { CrossEditorImportPanelView } from "../src/settings/CrossEditorImportPanel.js";
import { testDom } from "./domGlobals.js";

const pause = () => new Promise((resolve) => setTimeout(resolve, 20));

test("import panel: report first, then only checked clips are saved, never executable", async () => {
  const doc = testDom.window.document;
  const container = doc.getElementById("root")!;
  const root = createRoot(container);
  const saved: ContextualClipInput[] = [];
  let picks = 0;
  try {
    await act(async () =>
      root.render(
        <CrossEditorImportPanelView
          onPickFile={async () => {
            picks += 1;
            return {
              fileLabel: "snippets.json",
              text: JSON.stringify({
                Greet: { prefix: "greet", body: "hello ${1:name}" },
                Bad: { prefix: "bad", body: "$CURRENT_YEAR" },
              }),
            };
          }}
          loadImportContext={async () => ({ existingClipTitles: [], effectiveBindings: {} })}
          onSaveClips={async (clips) => {
            saved.push(...clips);
            return Object.fromEntries(clips.map((clip) => [clip.title, { ok: true }]));
          }}
          onApplyKeybindings={async () => ({})}
        />,
      ),
    );
    await act(async () => pause());
    assert.equal(picks, 0, "rendering reads no file");
    assert.equal(saved.length, 0);

    const pick = doc.querySelector<HTMLButtonElement>("[data-testid='cross-editor-import-pick']");
    assert.ok(pick);
    await act(async () => pick.click());
    await act(async () => pause());

    const items = doc.querySelectorAll("[data-testid='cross-editor-import-item']");
    assert.equal(items.length, 2, "one row per snippet");
    assert.match(container.textContent ?? "", /Can import/u);
    assert.match(container.textContent ?? "", /Not imported/u);
    assert.equal(saved.length, 0, "nothing is saved before Apply");

    const apply = doc.querySelector<HTMLButtonElement>("[data-testid='cross-editor-import-apply']");
    assert.ok(apply);
    await act(async () => apply.click());
    await act(async () => pause());

    assert.equal(saved.length, 1, "only the translatable, checked snippet is saved");
    assert.equal(saved[0]?.title, "Greet");
    assert.equal(saved[0]?.executeOnTerminalInsert, false);
    assert.match(container.textContent ?? "", /Saved\./u);
  } finally {
    await act(async () => root.unmount());
  }
});

test("starter catalog: bundled entries included offline, suggested sources not loaded until Add", async () => {
  const doc = testDom.window.document;
  const container = doc.getElementById("root")!;
  const root = createRoot(container);
  const added: string[] = [];
  const entries = listBundledStarterCatalog();
  try {
    await act(async () =>
      root.render(
        <BundledStarterCatalogSectionView
          entries={entries}
          marketplaces={[]}
          operationId={null}
          onAddSuggestedSource={(source) => added.push(source)}
        />,
      ),
    );
    await act(async () => pause());
    const rendered = doc.querySelectorAll("[data-testid='bundled-starter-catalog-entry']");
    assert.equal(rendered.length, entries.length, "exactly the catalog entries render");
    assert.match(container.textContent ?? "", /Included — no download/u);
    assert.match(container.textContent ?? "", /Not loaded/u);
    assert.deepEqual(added, [], "rendering adds no source");

    const addButtons = doc.querySelectorAll<HTMLButtonElement>(
      "[data-testid='bundled-starter-catalog-add']",
    );
    assert.ok(addButtons.length > 0, "suggested sources offer Add");
    await act(async () => addButtons[0]!.click());
    assert.equal(added.length, 1, "Add is the explicit add-source operation");
    assert.ok(added[0]!.length > 0);
  } finally {
    await act(async () => root.unmount());
  }
});
