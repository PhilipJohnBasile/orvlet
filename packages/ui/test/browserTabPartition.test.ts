// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/browserTabPartition.test.ts
// specs/browser-use.md, "Browser profiles": an agent tab keeps the profile Main chose when it was created.
import assert from "node:assert/strict";
import test from "node:test";
import {
  applyBrowserUseSidePaneEvent,
  type BrowserUseSidePaneTab,
} from "../src/lib/workspaceSidePane.js";

const scope = { workspaceKey: "/work/app", ownerTaskId: "task-1" };
const event = { workspaceKey: "/work/app", sessionId: "task-1", tabId: "tab-1" };

test("a browser-use tab stores the partition from its first ready event and never changes it", () => {
  const first = applyBrowserUseSidePaneEvent(
    null,
    { ...event, partition: "persist:orvlet-browser-task-task-1" },
    scope,
  ).state;
  const later = applyBrowserUseSidePaneEvent(
    first,
    { ...event, partition: "persist:orvlet-embedded-browser" },
    scope,
  ).state;
  const tab = later.tabs.find((candidate) => candidate.type === "browser-use") as
    | BrowserUseSidePaneTab
    | undefined;
  assert.equal(tab?.partition, "persist:orvlet-browser-task-task-1");
});

test("a tab without a partition from Main uses the shared profile", () => {
  const state = applyBrowserUseSidePaneEvent(null, event, scope).state;
  const tab = state.tabs.find((candidate) => candidate.type === "browser-use") as
    | BrowserUseSidePaneTab
    | undefined;
  assert.equal(tab?.partition, undefined);
});
