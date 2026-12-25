// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/src/components/ui/__tests__/emptyStates.test.tsx
// Empty states use the shared recipe (DESIGN.md "Empty states"): a borderless icon tile, top-anchored by default,
// and no hand-made dashed boxes in the sidebar task slots or the Treemapping pane.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { Empty } from "../empty.js";

const read = (relative: string) => readFile(new URL(relative, import.meta.url), "utf8");

function iconTileClass(html: string): string {
  return /data-slot="empty-icon"[^>]*class="([^"]*)"|class="([^"]*)"[^>]*data-slot="empty-icon"/u
    .exec(html)
    ?.slice(1)
    .find(Boolean) ?? "";
}

test("the Empty icon tile has no border and the recipe anchors at the top", () => {
  const html = renderToStaticMarkup(<Empty icon={<svg />} title="Nothing here" description="Add something." />);
  const tile = iconTileClass(html);
  assert.notEqual(tile, "", "icon tile rendered");
  assert.doesNotMatch(tile, /(^|\s)border(\s|$)|border-border/u);
  assert.match(tile, /bg-surface/u);
  assert.match(html, /items-start justify-start/u, "default alignment is the top-start anchor");
});

test("sidebar task slots and the Treemapping pane draw no dashed boxes", async () => {
  for (const file of [
    "../../../workspace-grouped-tasks/task-item.tsx",
    "../../../workspace-grouped-tasks/draft-task-row.tsx",
    "../../../TreemappingPane.tsx",
  ]) {
    assert.doesNotMatch(await read(file), /border-dashed/u, file);
  }
  assert.match(await read("../../../TreemappingPane.tsx"), /<Empty\b/u, "Treemapping uses the shared Empty");
});
