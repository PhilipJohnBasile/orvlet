// specs/side-pane-layout.md "Dock per workspace". Run:
// pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/sidePaneWorkspaceDock.row2480.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import {
  MAX_SIDE_PANE_WORKSPACE_DOCKS,
  readWorkspaceSidePaneDock,
  writeWorkspaceSidePaneDock,
} from "../src/lib/sidePaneWorkspaceDock.js";

function memoryStorage() {
  const values = new Map<string, string>();
  return { getItem: (k: string) => values.get(k) ?? null, setItem: (k: string, v: string) => void values.set(k, v) };
}

test("each workspace remembers its own dock; an unknown workspace has none", () => {
  const storage = memoryStorage();
  writeWorkspaceSidePaneDock("/a", "left", storage);
  writeWorkspaceSidePaneDock("/b", "right", storage);
  assert.equal(readWorkspaceSidePaneDock("/a", storage), "left");
  assert.equal(readWorkspaceSidePaneDock("/b", storage), "right");
  assert.equal(readWorkspaceSidePaneDock("/c", storage), null);
});

test("a later write replaces the earlier dock for the same workspace only", () => {
  const storage = memoryStorage();
  writeWorkspaceSidePaneDock("/a", "left", storage);
  writeWorkspaceSidePaneDock("/b", "left", storage);
  writeWorkspaceSidePaneDock("/a", "right", storage);
  assert.equal(readWorkspaceSidePaneDock("/a", storage), "right");
  assert.equal(readWorkspaceSidePaneDock("/b", storage), "left");
});

test("the oldest workspaces are dropped beyond the bound; corrupt storage reads as none", () => {
  const storage = memoryStorage();
  for (let i = 0; i < MAX_SIDE_PANE_WORKSPACE_DOCKS + 3; i += 1) writeWorkspaceSidePaneDock(`/w${i}`, "left", storage);
  assert.equal(readWorkspaceSidePaneDock("/w0", storage), null);
  assert.equal(readWorkspaceSidePaneDock(`/w${MAX_SIDE_PANE_WORKSPACE_DOCKS + 2}`, storage), "left");
  storage.setItem("orvlet-side-pane-workspace-dock:v1", "{not json");
  assert.equal(readWorkspaceSidePaneDock("/w5", storage), null);
});
