// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row 2027 (specs/review-and-diff.md, "Last turn"): shell-origin files appear in the turn's Changes
// card and in the Review pane's Last turn scope, and a turn whose shell edits could not be tracked
// says so. Run: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/turnShellReceipts.row2027.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { TurnHeaderRow, V4ConversationFileChangesResult } from "@orvlet/shared/orvlet-protocol-v4";
import { SettingsTestProviders } from "./settingsTestProviders.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { TabStoreProvider } from "../src/store/TabStoreProvider.js";
import { lastTurnItemsToDataset } from "../src/GitPane/reviewScopes.js";
import { ConversationFileSummaryPanel } from "../src/v4/ConversationFileSummaryPanel.js";
import type { ConversationRowRenderContext } from "../src/v4/conversationRowContext.js";

const WORKSPACE = "/work/project";
const hunk = { oldStart: 1, oldLines: 1, newStart: 1, newLines: 2, lines: ["-a", "+b", "+c"] };
const details = (shell: "tracked" | "unavailable"): V4ConversationFileChangesResult => ({
  files: 2,
  additions: 4,
  deletions: 1,
  shell,
  items: [
    { path: `${WORKSPACE}/edited.ts`, additions: 1, deletions: 1, writeCount: 1, toolNames: ["Edit"], patches: [hunk] },
    { path: `${WORKSPACE}/generated.ts`, additions: 3, deletions: 0, writeCount: 1, toolNames: [], origin: "shell", patches: [hunk] },
  ],
});

async function renderCard(shell: "tracked" | "unavailable") {
  const header = {
    kind: "turnHeader",
    rowId: 1,
    entityId: "turn-1",
    turnId: "turn-1",
    state: "completedSuccess",
    fileChanges: { additions: 4, deletions: 1, files: 2, state: "active", shell },
  } as unknown as TurnHeaderRow;
  const context = {
    workspacePath: WORKSPACE,
    fetchFileChanges: async () => details(shell),
  } as unknown as ConversationRowRenderContext;
  const container = testDom.window.document.createElement("div");
  testDom.window.document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () =>
    root.render(
      <SettingsTestProviders>
        <OrvletIntlProvider>
          <TabStoreProvider>
            <ConversationFileSummaryPanel header={header} context={context} />
          </TabStoreProvider>
        </OrvletIntlProvider>
      </SettingsTestProviders>,
    ),
  );
  await act(async () => {
    (container.querySelector("button[aria-label='Expand changed files']") as HTMLElement).click();
  });
  for (let i = 0; i < 50 && !container.textContent?.includes("generated.ts"); i++) {
    await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
  }
  const text = container.textContent ?? "";
  await act(async () => root.unmount());
  return text;
}

test("the Changes card labels shell-origin files and does not label file-tool files", async () => {
  const text = await renderCard("tracked");
  assert.match(text, /2 files changed/u);
  assert.match(text, /generated\.ts/u);
  assert.equal((text.match(/Shell/gu) ?? []).length, 1, "one Shell label, on the generated file only");
  assert.doesNotMatch(text, /Shell edits not tracked/u);
});

test("the Changes card says when shell edits were not tracked", async () => {
  const text = await renderCard("unavailable");
  assert.match(text, /Shell edits not tracked/u);
});

test("the Last turn scope lists shell-origin files with their counts and says so in its label", () => {
  const dataset = lastTurnItemsToDataset(WORKSPACE, details("tracked").items, "the agent's last turn", [WORKSPACE], "tracked");
  const changes = dataset.sections.flatMap((section) => section.changes);
  assert.deepEqual(
    changes.map((change) => `${change.workspaceRelativePath} ${change.origin ?? "tool"} +${change.added} -${change.removed}`),
    ["edited.ts tool +1 -1", "generated.ts shell +3 -0"],
  );
  assert.equal(dataset.comparisonLabel, "the agent's last turn, including 1 file changed by shell commands");
  const untracked = lastTurnItemsToDataset(WORKSPACE, details("unavailable").items.slice(0, 1), "the agent's last turn", [WORKSPACE], "unavailable");
  assert.equal(untracked.comparisonLabel, "the agent's last turn (shell edits not tracked)");
  const plain = lastTurnItemsToDataset(WORKSPACE, details("tracked").items.slice(0, 1), "the agent's last turn", [WORKSPACE]);
  assert.equal(plain.comparisonLabel, "the agent's last turn");
});
