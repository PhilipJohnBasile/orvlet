// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Pure-CPU React/JSDOM render & interaction tests for Round 2 Wave B2 workbench council UI panels.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test, { after } from "node:test";
import React, { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { buildPromptTurnSnapshot, type PromptCacheBreakReport } from "@orvlet/shared/workbench/prompt-cache-inspector";
import { appendTrajectoryCheckpoint, createTrajectoryStore, forkTrajectoryAtTurn, type TrajectoryStoreState } from "@orvlet/shared/workbench/trajectory-time-travel";
import { DEFAULT_CLOUD_REFERENCE_RATE_CARDS, type LocalTokenUsageSample } from "@orvlet/shared/workbench/zero-egress-and-savings";
import type { CodingAgentTurnTelemetry } from "@orvlet/shared/cli-and-ops/harness-presets-and-telemetry";
import {
  createComposerReclaimState,
  recordPendingTurnActivity,
  serializeChatTable,
  submitComposerDraft,
  type ChatTableFormat,
  type ComposerReclaimState,
  type ReclaimEscapeResult,
} from "@orvlet/shared/workbench/composer-reclaim-and-scoping";
import {
  ComposerReclaimAndTableCopyControls,
  PromptCacheBreakInspectorPanel,
  TrajectoryTimeTravelPanel,
  ZeroEgressAndSavingsHeader,
} from "../src/workbench-council/index.js";

after(() => testDom.window.close());

interface MountedCtx {
  container: HTMLDivElement;
  byTestId: <T extends HTMLElement = HTMLElement>(id: string) => T;
  queryTestId: <T extends HTMLElement = HTMLElement>(id: string) => T | null;
}

async function withMounted(element: React.ReactElement, run: (ctx: MountedCtx) => Promise<void> | void) {
  const container = testDom.window.document.createElement("div");
  testDom.window.document.body.append(container);
  const root: Root = createRoot(container);
  const queryTestId = <T extends HTMLElement = HTMLElement>(id: string): T | null =>
    container.querySelector<T>(`[data-testid="${id}"]`);
  const byTestId = <T extends HTMLElement = HTMLElement>(id: string): T => {
    const el = queryTestId<T>(id);
    assert.ok(el, `missing data-testid="${id}"`);
    return el;
  };
  try {
    await act(async () => { root.render(element); });
    await run({ container, byTestId, queryTestId });
  } finally {
    await act(async () => { root.unmount(); });
    container.remove();
  }
}

function setInputValue(input: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  const proto =
    input instanceof testDom.window.HTMLTextAreaElement
      ? testDom.window.HTMLTextAreaElement.prototype
      : testDom.window.HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, "value")?.set?.call(input, value);
  input.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
}

test("PromptCacheBreakInspectorPanel (#3407) renders empty state when fewer than two turns exist", async () => {
  const singleTurn = [buildPromptTurnSnapshot("turn-1", [{ kind: "system", tokens: ["sys", "v1"] }])];
  await withMounted(<PromptCacheBreakInspectorPanel turns={singleTurn} />, ({ container }) => {
    assert.match(container.textContent ?? "", /No consecutive turns to inspect/u);
    assert.equal(container.querySelectorAll("select").length, 0);
  });
});

test("PromptCacheBreakInspectorPanel (#3407) renders hit ratio, divergence index, token bar, root cause badges, and timeline selection", async () => {
  const turns = [
    buildPromptTurnSnapshot("turn-1", [
      { kind: "system", tokens: ["s0", "s1"] },
      { kind: "tools", tokens: ["tool_a", "tool_b"] },
      { kind: "reasoning", tokens: ["r0", "r1", "r2"] },
      { kind: "user", tokens: ["u1"] },
    ]),
    buildPromptTurnSnapshot("turn-2", [
      { kind: "system", tokens: ["s0", "s1"] },
      { kind: "tools", tokens: ["tool_a", "tool_b"] },
      { kind: "reasoning", tokens: ["r0", "r1", "r2"] },
      { kind: "user", tokens: ["u1", "u2"] },
    ]),
    buildPromptTurnSnapshot("turn-3", [
      { kind: "system", tokens: ["s0", "s1"] },
      { kind: "tools", tokens: ["tool_a", "tool_MUTATED"] },
      { kind: "reasoning", tokens: ["r0", "r1", "r2"] },
      { kind: "user", tokens: ["u1", "u2", "u3"] },
    ]),
    buildPromptTurnSnapshot("turn-4", [
      { kind: "system", tokens: ["s0", "s1"] },
      { kind: "tools", tokens: ["tool_a", "tool_MUTATED"] },
      { kind: "user", tokens: ["u1", "u2", "u3", "u4"] },
    ]),
  ];

  const selectedReports: PromptCacheBreakReport[] = [];
  await withMounted(
    <PromptCacheBreakInspectorPanel
      turns={turns}
      options={{ prefillTokPerSec: 1000, kvBytesPerToken: 1024 }}
      onSelectTurn={(_idx, report) => selectedReports.push(report)}
    />,
    async ({ container, byTestId }) => {
      assert.equal(container.querySelectorAll("select").length, 0);
      assert.equal(byTestId("prompt-cache-cause-badge").getAttribute("data-cause"), "tools_schema_mutation");
      assert.match(byTestId("prompt-cache-cause-code").textContent ?? "", /tools_schema_mutation/u);
      assert.match(byTestId("prompt-cache-divergence-index").textContent ?? "", /Token #3/u);
      assert.match(byTestId("prompt-cache-token-counts").textContent ?? "", /Reused 3 · Wasted 6 · Fresh 7/u);
      assert.match(byTestId("prompt-cache-wasted-ms").textContent ?? "", /6\.0 ms/u);
      assert.match(byTestId("prompt-cache-extra-kv-bytes").textContent ?? "", /6\.0 KiB/u);
      assert.ok(byTestId("prompt-cache-token-bar"));
      assert.match(byTestId("prompt-cache-divergent-snippet").textContent ?? "", /tool_MUTATED/u);

      await act(async () => { byTestId<HTMLButtonElement>("prompt-cache-turn-row-0").click(); });
      assert.equal(byTestId("prompt-cache-cause-badge").getAttribute("data-cause"), "static_hit");
      assert.match(byTestId("prompt-cache-divergence-index").textContent ?? "", /None \(exact hit\)/u);

      await act(async () => { byTestId<HTMLButtonElement>("prompt-cache-turn-row-2").click(); });
      assert.equal(byTestId("prompt-cache-cause-badge").getAttribute("data-cause"), "dropped_reasoning_content");
      assert.equal(selectedReports.length, 2);
      assert.equal(selectedReports[1]?.cause, "dropped_reasoning_content");
    },
  );
});

function buildTrajectoryFixture(): TrajectoryStoreState {
  let store = createTrajectoryStore("main", "Main run", 100);
  store = appendTrajectoryCheckpoint(store, {
    branchId: "main", turnId: "t1", createdAtMs: 200,
    promptSummary: "Inspect failing parser test", assistantSummary: "Read parser.ts",
    toolCalls: [{ id: "c1", name: "read_file", argsHash: "h1", status: "ok", durationMs: 20 }],
    filePatches: [], promptTokens: 500, completionTokens: 120, latencyMs: 300, outcome: "in_progress",
  });
  store = appendTrajectoryCheckpoint(store, {
    branchId: "main", turnId: "t2", createdAtMs: 300,
    promptSummary: "Patch parser", assistantSummary: "Edited parser.ts",
    toolCalls: [{ id: "c2", name: "edit_file", argsHash: "h2", status: "ok", durationMs: 40 }],
    filePatches: [{ filePath: "src/parser.ts", status: "modified", linesAdded: 12, linesRemoved: 4, contentHash: "main-hash" }],
    promptTokens: 800, completionTokens: 200, latencyMs: 650, outcome: "fail",
  });
  store = forkTrajectoryAtTurn(store, {
    sourceTurnId: "t1", newBranchId: "alt-qwen", label: "Alt Qwen",
    overrideSpec: { modelId: "qwen3-32b", temperature: 0.2, toolPolicy: "strict_approval" }, createdAtMs: 350,
  });
  store = appendTrajectoryCheckpoint(store, {
    branchId: "alt-qwen", turnId: "t2-alt", createdAtMs: 400,
    promptSummary: "Patch parser conservatively", assistantSummary: "Fixed parser and tests passed",
    toolCalls: [
      { id: "c2b", name: "edit_file", argsHash: "h2-alt", status: "ok", durationMs: 35 },
      { id: "c3b", name: "run_tests", argsHash: "h3", status: "ok", durationMs: 90 },
    ],
    filePatches: [
      { filePath: "src/parser.ts", status: "modified", linesAdded: 6, linesRemoved: 2, contentHash: "alt-hash" },
      { filePath: "test/parser.test.ts", status: "added", linesAdded: 18, linesRemoved: 0, contentHash: "test-hash" },
    ],
    promptTokens: 620, completionTokens: 150, latencyMs: 480, outcome: "pass",
  });
  return store;
}

test("TrajectoryTimeTravelPanel (#3408) scrubs turns, forks with overrides, switches branches, and renders sibling fork-diff", async () => {
  const initialStore = buildTrajectoryFixture();
  let latestStore = initialStore;

  function Harness() {
    const [store, setStore] = useState<TrajectoryStoreState>(initialStore);
    return (
      <TrajectoryTimeTravelPanel
        store={store}
        nowMs={() => 999}
        onForkFromTurn={(_input, nextStore) => {
          latestStore = nextStore;
          setStore(nextStore);
        }}
      />
    );
  }

  await withMounted(<Harness />, async ({ container, byTestId }) => {
    assert.equal(container.querySelectorAll("select").length, 0);
    assert.match(byTestId("trajectory-scrub-position").textContent ?? "", /Turn 2 of 2 \(t2\)/u);

    await act(async () => { byTestId<HTMLButtonElement>("trajectory-scrub-prev").click(); });
    assert.match(byTestId("trajectory-scrub-position").textContent ?? "", /Turn 1 of 2 \(t1\)/u);
    assert.equal(byTestId<HTMLButtonElement>("trajectory-scrub-prev").disabled, true);

    await act(async () => { byTestId<HTMLButtonElement>("trajectory-scrub-next").click(); });
    assert.match(byTestId("trajectory-scrub-position").textContent ?? "", /Turn 2 of 2 \(t2\)/u);

    await act(async () => { byTestId<HTMLButtonElement>("trajectory-jump-t1").click(); });
    assert.match(byTestId("trajectory-scrub-position").textContent ?? "", /Turn 1 of 2 \(t1\)/u);

    assert.match(byTestId("trajectory-diff-lca").textContent ?? "", /LCA t1/u);
    assert.match(byTestId("trajectory-diff-divergence").textContent ?? "", /Divergence turn #1/u);
    assert.match(byTestId("trajectory-diff-prompt-delta").textContent ?? "", /-180 tok/u);
    assert.match(byTestId("trajectory-diff-latency-delta").textContent ?? "", /-170 ms/u);
    assert.match(byTestId("trajectory-diff-outcome").textContent ?? "", /fail.*pass/u);
    assert.match(byTestId("trajectory-diff-tool-list").textContent ?? "", /run_tests/u);
    assert.match(byTestId("trajectory-diff-file-summary").textContent ?? "", /Right only: 1/u);
    assert.match(byTestId("trajectory-diff-file-summary").textContent ?? "", /Different: 1/u);

    await act(async () => { setInputValue(byTestId<HTMLInputElement>("trajectory-fork-temp-input"), "3.5"); });
    await act(async () => { byTestId<HTMLButtonElement>("trajectory-fork-submit").click(); });
    assert.match(byTestId("trajectory-fork-error").textContent ?? "", /between 0 and 2/u);
    assert.equal(Object.keys(latestStore.branches).length, 2);

    await act(async () => {
      setInputValue(byTestId<HTMLInputElement>("trajectory-fork-label-input"), "Low temp probe");
      setInputValue(byTestId<HTMLInputElement>("trajectory-fork-model-input"), "gemma-4-27b");
      setInputValue(byTestId<HTMLInputElement>("trajectory-fork-temp-input"), "0.1");
    });
    await act(async () => { byTestId<HTMLButtonElement>("trajectory-fork-submit").click(); });
    assert.equal(Object.keys(latestStore.branches).length, 3);
    const createdBranch = Object.values(latestStore.branches).find((b) => b.label === "Low temp probe");
    assert.equal(createdBranch?.forkFromTurnId, "t1");
    assert.equal(createdBranch?.overrideSpec.modelId, "gemma-4-27b");
    assert.equal(createdBranch?.overrideSpec.temperature, 0.1);

    await act(async () => { byTestId<HTMLButtonElement>("trajectory-branch-alt-qwen").click(); });
    assert.match(byTestId("trajectory-scrub-position").textContent ?? "", /Turn 2 of 2 \(t2-alt\)/u);
  });
});

test("ZeroEgressAndSavingsHeader (#3411 & #3428) renders all 3 egress states, savings meter, rate-card switcher, and silent-fallback pill", async () => {
  const tokenSamples: LocalTokenUsageSample[] = [
    { sessionId: "s1", uncachedInputTokens: 1_000_000, cachedInputTokens: 0, outputTokens: 0 },
    { sessionId: "s2", uncachedInputTokens: 1_000_000, cachedInputTokens: 0, outputTokens: 0 },
  ];
  const cleanTurn: CodingAgentTurnTelemetry = {
    taskId: "task-1", presetId: "structured-tools", passed: true,
    inputTokens: 1000, cachedInputTokens: 800, outputTokens: 200, agentWallMs: 500, totalTaskWallMs: 700,
    toolCalls: [{ toolName: "read_file", scope: "main" }], refusalOutcome: "none",
    requestedModel: "qwen3-32b", servedModel: "qwen3-32b",
  };
  const fallbackTurns: CodingAgentTurnTelemetry[] = [
    cleanTurn,
    { ...cleanTurn, taskId: "task-2", refusalOutcome: "silent_fallback", requestedModel: "claude-opus-4", servedModel: "claude-3-5-haiku-fallback" },
  ];

  await withMounted(
    <ZeroEgressAndSavingsHeader
      egressInput={{
        sessionId: "s1", sessionStartedAtMs: 1000, auditLoggingActive: true, workOfflineEnforced: true,
        records: [
          { time: 1100, sessionId: "s1", process: "engine", host: "127.0.0.1", decision: "allowed" },
          { time: 1200, sessionId: "s1", process: "agent", host: "api.example.com", decision: "blocked" },
        ],
      }}
      tokenSamples={tokenSamples}
      activeSessionId="s1"
      rateCards={DEFAULT_CLOUD_REFERENCE_RATE_CARDS}
      telemetryTurns={[cleanTurn]}
    />,
    async ({ container, byTestId, queryTestId }) => {
      assert.equal(container.querySelectorAll("select").length, 0);
      assert.equal(byTestId("zero-egress-badge").getAttribute("role"), "status");
      assert.equal(byTestId("zero-egress-badge").getAttribute("data-egress-state"), "verified_zero_egress");
      assert.equal(byTestId("zero-egress-state-label").textContent, "Verified Zero Egress");
      assert.match(byTestId("zero-egress-outbound-count").textContent ?? "", /0 outbound/u);
      assert.match(byTestId("zero-egress-blocked-count").textContent ?? "", /1 blocked/u);
      assert.equal(byTestId("cloud-savings-session-usd").textContent, "$15.00");
      assert.equal(byTestId("cloud-savings-cumulative-usd").textContent, "$30.00");
      assert.equal(queryTestId("silent-fallback-warning-pill"), null);

      await act(async () => { byTestId<HTMLButtonElement>("savings-rate-card-balanced-cloud-coder").click(); });
      assert.equal(byTestId("cloud-savings-session-usd").textContent, "$3.00");
      assert.equal(byTestId("cloud-savings-cumulative-usd").textContent, "$6.00");
    },
  );

  await withMounted(
    <ZeroEgressAndSavingsHeader
      egressInput={{ sessionId: "s1", sessionStartedAtMs: 1000, auditLoggingActive: false, workOfflineEnforced: false, records: [] }}
    />,
    ({ byTestId }) => {
      assert.equal(byTestId("zero-egress-badge").getAttribute("data-egress-state"), "local_only_unverified");
      assert.equal(byTestId("zero-egress-state-label").textContent, "Local Only (Unverified)");
    },
  );

  await withMounted(
    <ZeroEgressAndSavingsHeader
      egressInput={{
        sessionId: "s1", sessionStartedAtMs: 1000, auditLoggingActive: true, workOfflineEnforced: false,
        records: [{ time: 1300, sessionId: "s1", process: "agent", host: "api.anthropic.com", decision: "allowed", bytesSent: 2048 }],
      }}
      telemetryTurns={fallbackTurns}
    />,
    ({ byTestId }) => {
      assert.equal(byTestId("zero-egress-badge").getAttribute("data-egress-state"), "egress_observed");
      assert.equal(byTestId("zero-egress-state-label").textContent, "Egress Observed");
      assert.match(byTestId("zero-egress-outbound-count").textContent ?? "", /1 outbound/u);
      assert.equal(byTestId("silent-fallback-warning-pill").getAttribute("role"), "alert");
      assert.match(byTestId("silent-fallback-models").textContent ?? "", /claude-3-5-haiku-fallback/u);
    },
  );
});

test("ComposerReclaimAndTableCopyControls (#3402 & #3404) reclaims text+image pills on Esc, blocks after assistant activity, toggles plain-text, and copies TSV/CSV/Markdown", async () => {
  const initialPending = submitComposerDraft(
    createComposerReclaimState({
      text: "Compare these two benchmark screenshots",
      attachments: [
        { id: "img-1", kind: "image", name: "bench-a.png", mimeType: "image/png", sizeBytes: 4096 },
        { id: "img-2", kind: "image", name: "bench-b.png", mimeType: "image/png", sizeBytes: 2048 },
      ],
    }),
    "turn-42",
    500,
  );
  const tableData = { headers: ["Model", "Note"], rows: [["Qwen3", "Fast, \"quoted\" | ok"]] };
  const copied: Array<{ format: ChatTableFormat; text: string }> = [];
  const reclaimResults: ReclaimEscapeResult[] = [];

  function Harness({ startState }: { readonly startState: ComposerReclaimState }) {
    const [state, setState] = useState<ComposerReclaimState>(startState);
    const [plainText, setPlainText] = useState(false);
    return (
      <ComposerReclaimAndTableCopyControls
        reclaimState={state}
        onReclaimResult={(result) => { reclaimResults.push(result); setState(result.state); }}
        onDraftChange={(draft) => setState((prev) => ({ ...prev, draft }))}
        plainTextMode={plainText}
        onPlainTextModeChange={setPlainText}
        tableData={tableData}
        onCopyTable={(payload) => { copied.push(payload); }}
      />
    );
  }

  await withMounted(<Harness startState={initialPending} />, async ({ container, byTestId, queryTestId }) => {
    assert.equal(container.querySelectorAll("select").length, 0);
    assert.equal(byTestId("composer-reclaim-banner").getAttribute("data-reclaimable"), "true");

    await act(async () => {
      byTestId<HTMLTextAreaElement>("composer-draft-textarea").dispatchEvent(
        new testDom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
      );
    });
    assert.equal(reclaimResults.at(-1)?.reclaimed, true);
    assert.equal(byTestId<HTMLTextAreaElement>("composer-draft-textarea").value, "Compare these two benchmark screenshots");
    assert.ok(byTestId("composer-attachment-pill-img-1"));
    assert.ok(byTestId("composer-attachment-pill-img-2"));
    assert.equal(queryTestId("composer-reclaim-banner"), null);

    // Markdown mode wraps selection on "*"; plain-text mode replaces instead of wrapping
    const textarea = byTestId<HTMLTextAreaElement>("composer-draft-textarea");
    textarea.selectionStart = 0;
    textarea.selectionEnd = 7;
    await act(async () => {
      textarea.dispatchEvent(new testDom.window.KeyboardEvent("keydown", { key: "*", bubbles: true, cancelable: true }));
    });
    assert.equal(textarea.value.startsWith("*Compare*"), true);

    const toggle = byTestId<HTMLButtonElement>("plain-text-mode-toggle");
    assert.equal(toggle.getAttribute("aria-pressed"), "false");
    await act(async () => { toggle.click(); });
    assert.equal(toggle.getAttribute("aria-pressed"), "true");

    for (const format of ["tsv", "csv", "markdown"] as const) {
      await act(async () => { byTestId<HTMLButtonElement>(`chat-table-copy-${format}`).click(); });
    }
    assert.deepEqual(
      copied,
      (["tsv", "csv", "markdown"] as const).map((format) => ({
        format,
        text: serializeChatTable(tableData.headers, tableData.rows, format),
      })),
    );
  });

  const activeState = recordPendingTurnActivity(initialPending, "turn-42", "token");
  await withMounted(<Harness startState={activeState} />, async ({ byTestId }) => {
    assert.equal(byTestId("composer-reclaim-banner").getAttribute("data-reclaimable"), "false");
    assert.equal(byTestId<HTMLButtonElement>("composer-reclaim-button").disabled, true);
    await act(async () => {
      byTestId<HTMLTextAreaElement>("composer-draft-textarea").dispatchEvent(
        new testDom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
      );
    });
    const last = reclaimResults.at(-1);
    assert.ok(last && !last.reclaimed && last.reason === "assistant_already_started");
    assert.equal(byTestId<HTMLTextAreaElement>("composer-draft-textarea").value, "");
  });
});
