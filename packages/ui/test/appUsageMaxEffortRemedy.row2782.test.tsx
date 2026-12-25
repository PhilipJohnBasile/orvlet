// Row 2782: the max-effort usage warning offers a one-click cheaper reasoning level for the next
// task in the active project, and Undo restores the remembered choice.
// Run with: TSX_TSCONFIG_PATH=./tsconfig.json node --import tsx --test test/appUsageMaxEffortRemedy.row2782.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { AppUsageSnapshot } from "@orvlet/shared";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { AppUsageAttributionSection } from "../src/settings/usage-stats/AppUsageAttributionSection.js";
import { cheaperReasoningLevel } from "../src/settings/usage-stats/maxEffortRemedy.js";
import { readComposerRecent, setComposerRecentModelSelection } from "../src/lib/composerRecent.js";
import { TabStoreProvider, useTabStoreApi } from "../src/store/TabStoreProvider.js";
import type { TabStore } from "../src/store/tabStore.js";

const workspace = "/project";
const snapshot: AppUsageSnapshot = {
  range: "7d", generatedAt: 1, timeZone: "UTC", source: "agent-db",
  summary: {
    totalTokens: 0, inputTokens: 0, outputTokens: 0, reasoningTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0,
    cacheHitRate: 0, totalSessions: 0, totalTurns: 0, toolCallCount: 0, toolErrorRate: 0, modelErrorRate: 0,
    avgTimeToFirstTokenMs: null, avgTurnDurationMs: null, activeDays: 0, currentStreakDays: 0, longestSessionMs: 0,
    longestStreakDays: 0, peakDayTokens: 0, favoriteModel: null,
  },
  heatmap: { startDate: null, endDate: null, maxTokens: 0, weeks: [] },
  dailyModelUsage: [], models: [], tools: [],
  attribution: {
    skills: [], subagents: [], plugins: [], mcpServers: [], loops: [],
    costDrivers: [{ kind: "max-effort", flagged: true, count: 3, tokens: 9000, detail: [] }],
  },
};

test("the lowest declared level is offered unless it is already the remembered choice", () => {
  assert.equal(cheaperReasoningLevel(["low", "medium", "high", "max"], "max"), "low");
  assert.equal(cheaperReasoningLevel(["low", "max"], "low"), null);
  assert.equal(cheaperReasoningLevel([], "max"), null);
});

test("apply lowers the remembered next-task level and Undo restores it", async () => {
  const view = {
    providers: [
      {
        providerId: "local",
        models: [
          {
            modelId: "writer",
            config: { optionSpecs: { reasoningLevel: { values: ["low", "medium", "high", "max"] } } },
          },
        ],
      },
    ],
  } as never;
  const modelSelectionService = {
    getView: async () => view,
    onDidChange: () => ({ dispose: () => {} }),
  } as never;
  setComposerRecentModelSelection(workspace, { providerId: "local", modelId: "writer", options: { reasoningLevel: "max" } });
  let tabApi: TabStore | null = null;
  function TabProbe() {
    tabApi = useTabStoreApi();
    return null;
  }

  const host = testDom.window.document.createElement("div");
  testDom.window.document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(
      <OrvletIntlProvider>
        <ServiceProvider services={{ modelSelectionService } as never}>
          <TabStoreProvider>
            <TabProbe />
            <AppUsageAttributionSection snapshot={snapshot} />
          </TabStoreProvider>
        </ServiceProvider>
      </OrvletIntlProvider>,
    );
  });
  await act(async () => {
    tabApi!.setState({ activeWorkspacePath: workspace, activeWorkspaceIdentity: null });
  });
  const apply = () => host.querySelector('[data-testid="usage-remedy-max-effort-apply"]') as HTMLElement | null;
  for (let attempt = 0; attempt < 50 && !apply(); attempt += 1) {
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
  }
  assert.ok(apply(), "the remedy button is offered for a flagged max-effort driver");
  await act(async () => apply()!.click());
  assert.equal(readComposerRecent(workspace)?.modelSelection?.options?.reasoningLevel, "low");
  const undo = host.querySelector('[data-testid="usage-remedy-max-effort-undo"]') as HTMLElement | null;
  assert.ok(undo, "Undo is offered after the change");
  await act(async () => undo!.click());
  assert.equal(readComposerRecent(workspace)?.modelSelection?.options?.reasoningLevel, "max");
  await act(async () => root.unmount());
  host.remove();
});
