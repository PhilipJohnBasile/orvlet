import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { normalizeAppearancePreferences } from "@orvlet/shared/appearance-preferences";
import { buildConversationMinimapEntries, formatMinimapTurnLabel } from "@/v4/conversationTurnMinimapModel.js";
import { deriveTurnFollowUpSuggestions } from "@/v4/turnFollowUpSuggestionsModel.js";
import { detectStaleComposerContext } from "@/v4/composer/staleComposerModel.js";
import { computeComposerContextUsage, formatCompactTokenCount } from "@/v4/composer/composerContextUsageModel.js";
import { computeUnifiedMemoryBreakdown } from "@/settings/local-models/UnifiedMemoryStackedBar.js";
import { computeTtftDistribution } from "@/settings/model-library/TTFTDistributionCard.js";
import {
  findNextAttentionTask,
  resolveWorkspacePrStatusPill,
} from "@/WorkspaceSidebar/prStatusPillModel.js";
import {
  detectActiveViewportPreset,
  rotateViewportSize,
} from "@/browser-use/browserViewportPresets.js";
import {
  buildAgentTopologyGraph,
  resolveTopologyTone,
} from "@/agent-manager/agentTopologyGraphModel.js";
import { parseAgentManagerLayout } from "@/agent-manager/agentBoardModel.js";
import {
  QUIT_HOLD_DURATION_MS,
  computeQuitHoldProgress,
  formatQuitGuardReason,
  shouldGuardQuit,
} from "@/quit-hold/quitHoldModel.js";
import {
  canNavigateBack,
  canNavigateForward,
  createNavigationHistory,
  pushNavigationHistory,
  stepNavigationHistory,
} from "@/navigation/navigationHistoryModel.js";
import { deriveDeterministicMonogramColor, deriveMonogramText } from "@/lib/projectPrefs.js";
import {
  buildUpdateEverythingItems,
  summarizeUpdateEverything,
} from "@/updates/updateEverythingModel.js";
import { formatEngineLoadedPill } from "@/status-bar/statusBarModel.js";
import {
  formatTrayTooltip,
  resolveDockBadgeLabel,
  resolveTrayStatusState,
} from "../../desktop/src/main/trayStatusState.js";

describe("Wave 11 Dock UI & UX features (Groups 1–5)", () => {
  it("Group 1 (#1): builds hover-expanding minimap entries with single-line labels", () => {
    assert.equal(formatMinimapTurnLabel("   ", 2), "Turn 2");
    const longLabel = formatMinimapTurnLabel("a".repeat(70), 1);
    assert.ok(longLabel.endsWith("…"));
    const entries = buildConversationMinimapEntries(
      [
        { key: "t1", unitIndex: 0, rowId: 1, userPreview: "Fix login\nflow", isRunning: false },
        { key: "t2", unitIndex: 1, rowId: 2, userPreview: "Add unit tests", isRunning: true },
      ],
      1,
    );
    assert.equal(entries.length, 2);
    assert.equal(entries[0]?.label, "Fix login flow");
    assert.equal(entries[1]?.active, true);
    assert.equal(entries[1]?.isRunning, true);
  });

  it("Group 1 (#2): derives post-turn follow-up suggestions and stays empty on short replies", () => {
    assert.deepEqual(
      deriveTurnFollowUpSuggestions({ assistantText: "Done.", hasFileChanges: false }),
      [],
    );
    const afterEdits = deriveTurnFollowUpSuggestions({
      assistantText: "Updated the parser and serializer to preserve line offsets cleanly.",
      hasFileChanges: true,
    });
    assert.ok(afterEdits.length >= 2);
    assert.equal(afterEdits[0]?.id, "run-tests");
  });

  it("Group 1 (#4): detects branch changes and workspace file drift for stale composer notice", () => {
    const branchChange = detectStaleComposerContext({
      baseline: { branchName: "main", changedFilesCount: 0 },
      current: { branchName: "feat/polish", changedFilesCount: 1 },
      dismissedKey: null,
    });
    assert.equal(branchChange?.kind, "branch-changed");
    assert.equal(branchChange?.toBranch, "feat/polish");

    const dismissed = detectStaleComposerContext({
      baseline: { branchName: "main", changedFilesCount: 0 },
      current: { branchName: "feat/polish", changedFilesCount: 1 },
      dismissedKey: branchChange?.key ?? null,
    });
    assert.equal(dismissed, null);
  });

  it("Group 2 (#6, #7, #10): computes unified memory stacked segments, loaded pill, and TTFT percentiles", () => {
    const breakdown = computeUnifiedMemoryBreakdown({
      budgetBytes: 32 * 1024 ** 3,
      modelTensorBytes: 12 * 1024 ** 3,
      kvCacheBytes: 4 * 1024 ** 3,
      mlxPeakBytes: 20 * 1024 ** 3,
    });
    assert.ok(breakdown);
    assert.ok(breakdown.weightsPct > 30 && breakdown.kvCachePct > 10);
    assert.ok(breakdown.peakPct !== null && breakdown.peakPct > 55);

    const wiredWeights = computeUnifiedMemoryBreakdown({
      budgetBytes: 32 * 1024 ** 3,
      processFootprintBytes: 549 * 1024 ** 2,
      modelTensorBytes: 12.6 * 1024 ** 3,
      kvCacheBytes: 256 * 1024 ** 2,
    });
    assert.ok(wiredWeights);
    assert.equal(wiredWeights.liveBytes, 12.6 * 1024 ** 3);

    const pill = formatEngineLoadedPill({
      process: "running",
      status: {
        model: { id: "qwen3-32b", name: "Qwen3-32B-Q4", weightsBytes: 18.4 * 1024 ** 3 },
        memory: { processFootprintBytes: 18.4 * 1024 ** 3 },
      },
    } as never);
    assert.equal(pill?.name, "Qwen3-32B-Q4");
    assert.ok(pill?.footprintLabel?.includes("GiB"));

    const wiredPill = formatEngineLoadedPill({
      process: "running",
      status: {
        model: { id: "olala", name: "Olala-v1.0-mini-7A1B", weightsBytes: 12.6 * 1024 ** 3 },
        memory: { processFootprintBytes: 300 * 1024 ** 2 },
      },
    } as never);
    assert.equal(wiredPill?.footprintLabel, "13 GiB");

    const ttft = computeTtftDistribution([
      { timeToFirstTokenMilliseconds: 110 },
      { timeToFirstTokenMilliseconds: 240 },
      { timeToFirstTokenMilliseconds: 680 },
      { timeToFirstTokenMilliseconds: 1400 },
    ]);
    assert.ok(ttft);
    assert.equal(ttft.samples, 4);
    assert.equal(ttft.maxMs, 1400);
    assert.equal(ttft.buckets.length, 5);
  });

  it("Group 3 (#13, #14): resolves PR status pills, attention jump order, and viewport preset rotation", () => {
    const pill = resolveWorkspacePrStatusPill(
      {
        "ws:1": {
          workspaceKey: "ws",
          taskId: "task-1",
          number: 42,
          status: "mergeable",
        } as never,
      },
      "ws",
    );
    assert.equal(pill?.label, "Ready to merge");
    assert.equal(pill?.tone, "ready");

    const next = findNextAttentionTask({
      candidates: [
        { workspacePath: "/a", taskId: "t1", unread: false },
        { workspacePath: "/a", taskId: "t2", unread: true },
        { workspacePath: "/a", taskId: "t3", unread: false, pinned: true },
      ],
      currentTaskId: "t1",
    });
    assert.equal(next?.taskId, "t2");

    assert.equal(detectActiveViewportPreset({ width: 390, height: 844 }), "mobile");
    assert.deepEqual(rotateViewportSize({ width: 390, height: 844 }), { width: 844, height: 390 });
  });

  it("Group 4 (#15, #16, #18): computes composer context meter, topology layout, and tray status states", () => {
    assert.equal(computeComposerContextUsage(null), null);
    assert.equal(formatCompactTokenCount(64_000), "64k");
    const highUsage = computeComposerContextUsage({
      contextWindow: { usedTokens: 96_000, maxTokens: 128_000 },
    });
    assert.equal(highUsage?.tone, "amber");
    assert.equal(highUsage?.shouldOfferCompact, true);

    assert.equal(parseAgentManagerLayout("graph"), "graph");
    assert.equal(resolveTopologyTone("approval"), "attention");
    const graph = buildAgentTopologyGraph([
      {
        key: "p1",
        hostKey: "__base__",
        label: "Orvlet",
        isRemote: false,
        isNoProject: false,
        entries: [
          {
            key: "e1",
            projectKey: "p1",
            taskId: "t1",
            workspacePath: "/Orvlet",
            title: "Run tests",
            status: "running",
            since: 0,
            lastActivityAt: 0,
            subagents: [],
            subagentsRunning: 1,
            subagentsEnded: 0,
            workflowRuns: [],
          },
        ],
      },
    ]);
    assert.equal(graph.hubs.length, 1);
    assert.equal(graph.runs.length, 1);
    assert.equal(graph.edges.length, 1);

    assert.equal(resolveTrayStatusState({ runningCount: 0, waitingCount: 0, unreadCount: 0 }), "idle");
    assert.equal(resolveTrayStatusState({ runningCount: 1, waitingCount: 0, unreadCount: 2 }), "running");
    assert.equal(resolveTrayStatusState({ runningCount: 0, waitingCount: 1, unreadCount: 0 }), "unread");
    assert.equal(
      formatTrayTooltip("Orvlet", "running", { runningCount: 2, waitingCount: 0, unreadCount: 0 }),
      "Orvlet — 2 running",
    );
    assert.equal(resolveDockBadgeLabel({ runningCount: 0, waitingCount: 1, unreadCount: 0 }), "!");
  });

  it("Group 5 (#19–#23): validates quit-hold, history swipe stack, project monograms, glass surface, and update aggregator", () => {
    assert.equal(shouldGuardQuit({ runningAgentCount: 0, loadedLocalModelName: null }), false);
    assert.equal(shouldGuardQuit({ runningAgentCount: 1, loadedLocalModelName: "Qwen3" }), true);
    assert.equal(computeQuitHoldProgress(QUIT_HOLD_DURATION_MS / 2), 0.5);
    assert.ok(formatQuitGuardReason({ runningAgentCount: 2, loadedLocalModelName: "Qwen3" }).includes("2 active agents"));

    let nav = createNavigationHistory({ tabId: "tab-1", taskId: "a" });
    nav = pushNavigationHistory(nav, { tabId: "tab-1", taskId: "b" });
    nav = pushNavigationHistory(nav, { tabId: "tab-2", taskId: "c" });
    assert.equal(canNavigateBack(nav), true);
    assert.equal(canNavigateForward(nav), false);
    const steppedBack = stepNavigationHistory(nav, "back");
    assert.equal(steppedBack.target?.taskId, "b");
    assert.equal(canNavigateForward(steppedBack.state), true);

    assert.equal(deriveMonogramText("Orvlet Studio"), "OS");
    assert.equal(
      deriveDeterministicMonogramColor("/Users/dev/Orvlet"),
      deriveDeterministicMonogramColor("/Users/dev/Orvlet"),
    );

    const glassPrefs = normalizeAppearancePreferences({ surfaceStyle: "glass" });
    assert.equal(glassPrefs.surfaceStyle, "glass");
    const defaultPrefs = normalizeAppearancePreferences({});
    assert.equal(defaultPrefs.surfaceStyle, undefined);

    const updateItems = buildUpdateEverythingItems({
      appVersion: "1.4.0",
      appAvailableVersion: "1.5.0",
      engineRunning: true,
      plugins: [{ id: "p1", name: "Git Helper", version: "1.0.0", availableVersion: "1.1.0" }],
      cliInstalled: true,
      cliVersion: "1.4.0",
      cliNeedsUpdate: false,
    });
    const summary = summarizeUpdateEverything(updateItems);
    assert.equal(summary.pendingCount, 2);
    assert.equal(summary.hasUpdates, true);
  });
});
