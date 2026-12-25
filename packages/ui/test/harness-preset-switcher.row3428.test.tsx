// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Pure-CPU React/JSDOM tests for HarnessPresetSwitcherCard (#3428, specs/aa-coding-agent-eval-and-harness-presets.md).
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test, { after } from "node:test";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type {
  CodingAgentTurnTelemetry,
  HarnessPresetRecommendation,
  HarnessToolSurfacePresetId,
} from "@orvlet/shared/cli-and-ops/harness-presets-and-telemetry";
import { HarnessPresetSwitcherCard } from "../src/workbench-council/index.js";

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
    await act(async () => {
      root.render(element);
    });
    await run({ container, byTestId, queryTestId });
  } finally {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  }
}

test("#3428 HarnessPresetSwitcherCard recommends model-family preset, warns on affinity inversion, and resets cleanly", async () => {
  const selections: Array<{ id: HarnessToolSurfacePresetId; warning: string | null }> = [];

  await withMounted(
    <HarnessPresetSwitcherCard
      modelId="Qwen/Qwen3.8-27B"
      onSelectPreset={(id: HarnessToolSurfacePresetId, rec: HarnessPresetRecommendation) => {
        selections.push({ id, warning: rec.affinityWarning });
      }}
    />,
    async ({ container, byTestId, queryTestId }) => {
      assert.equal(container.querySelectorAll("select").length, 0);
      assert.equal(byTestId("harness-preset-switcher-card").getAttribute("data-active-preset"), "structured-tools");
      assert.equal(byTestId("harness-preset-switcher-card").getAttribute("data-affinity-caution"), "false");
      assert.equal(byTestId("harness-preset-model-id").textContent, "Qwen/Qwen3.8-27B");
      assert.equal(byTestId("harness-preset-recommendation-status").textContent, "Recommended");
      assert.equal(queryTestId("harness-preset-affinity-warning"), null);
      assert.match(byTestId("harness-preset-tools").textContent ?? "", /edit_files_batch/u);

      // Selecting patch-centric on Qwen triggers the harness-affinity inversion alert.
      await act(async () => {
        byTestId<HTMLButtonElement>("harness-preset-option-patch-centric").click();
      });
      assert.equal(byTestId("harness-preset-switcher-card").getAttribute("data-active-preset"), "patch-centric");
      assert.equal(byTestId("harness-preset-switcher-card").getAttribute("data-affinity-caution"), "true");
      assert.equal(byTestId("harness-preset-recommendation-status").textContent, "Custom override");
      const warningEl = byTestId("harness-preset-affinity-warning");
      assert.equal(warningEl.getAttribute("role"), "alert");
      assert.match(warningEl.textContent ?? "", /Harness-affinity caution/u);
      assert.match(byTestId("harness-preset-flags").textContent ?? "", /Compact patch grammar/u);
      assert.equal(selections.length, 1);
      assert.equal(selections[0]?.id, "patch-centric");
      assert.ok(selections[0]?.warning);

      // Switching to minimal-shell clears the warning and shows Subagents off.
      await act(async () => {
        byTestId<HTMLButtonElement>("harness-preset-option-minimal-shell").click();
      });
      assert.equal(byTestId("harness-preset-switcher-card").getAttribute("data-active-preset"), "minimal-shell");
      assert.equal(queryTestId("harness-preset-affinity-warning"), null);
      assert.match(byTestId("harness-preset-flags").textContent ?? "", /Subagents off/u);
      assert.match(byTestId("harness-preset-tools").textContent ?? "", /run_shell/u);

      // Reset button restores the model's recommended preset.
      await act(async () => {
        byTestId<HTMLButtonElement>("harness-preset-reset-recommended").click();
      });
      assert.equal(byTestId("harness-preset-switcher-card").getAttribute("data-active-preset"), "structured-tools");
      assert.equal(byTestId("harness-preset-recommendation-status").textContent, "Recommended");
      assert.equal(queryTestId("harness-preset-reset-recommended"), null);
    },
  );

  // Codex / GPT family recommends patch-centric without any affinity warning.
  await withMounted(
    <HarnessPresetSwitcherCard modelId="gpt-5.4-codex" />,
    ({ byTestId, queryTestId }) => {
      assert.equal(byTestId("harness-preset-switcher-card").getAttribute("data-active-preset"), "patch-centric");
      assert.equal(byTestId("harness-preset-switcher-card").getAttribute("data-affinity-caution"), "false");
      assert.equal(byTestId("harness-preset-recommendation-status").textContent, "Recommended");
      assert.equal(queryTestId("harness-preset-affinity-warning"), null);
    },
  );
});

test("#3428 HarnessPresetSwitcherCard renders cache hit %, main/subagent bloat warning, and refusal/silent-fallback taxonomy", async () => {
  const turns: CodingAgentTurnTelemetry[] = [
    {
      taskId: "t1",
      presetId: "structured-tools",
      passed: true,
      inputTokens: 1000,
      cachedInputTokens: 800,
      outputTokens: 200,
      agentWallMs: 1200,
      totalTaskWallMs: 2400,
      toolCalls: [
        { toolName: "read_file", scope: "main" },
        { toolName: "read_file", scope: "main" },
        { toolName: "edit_file", scope: "main" },
        { toolName: "repo_search", scope: "subagent" },
        { toolName: "read_file", scope: "subagent" },
        { toolName: "grep_search", scope: "subagent" },
        { toolName: "run_tests", scope: "subagent" },
        { toolName: "read_file", scope: "subagent" },
      ],
      refusalOutcome: "none",
      requestedModel: "Qwen/Qwen3.8-27B",
      servedModel: "Qwen/Qwen3.8-27B",
    },
    {
      taskId: "t2",
      presetId: "structured-tools",
      passed: false,
      inputTokens: 1000,
      cachedInputTokens: 900,
      outputTokens: 100,
      agentWallMs: 1800,
      totalTaskWallMs: 3000,
      toolCalls: [
        { toolName: "edit_file", scope: "main" },
        { toolName: "read_file", scope: "main" },
        { toolName: "run_shell", scope: "subagent" },
        { toolName: "repo_search", scope: "subagent" },
        { toolName: "read_file", scope: "subagent" },
        { toolName: "grep_search", scope: "subagent" },
      ],
      refusalOutcome: "blocked",
      requestedModel: "Qwen/Qwen3.8-27B",
      servedModel: "Qwen/Qwen3.8-27B",
    },
    {
      taskId: "t3",
      presetId: "structured-tools",
      passed: true,
      inputTokens: 1000,
      cachedInputTokens: 700,
      outputTokens: 150,
      agentWallMs: 2500,
      totalTaskWallMs: 4100,
      toolCalls: [
        { toolName: "run_shell", scope: "main" },
        { toolName: "edit_file", scope: "main" },
        { toolName: "read_file", scope: "main" },
        { toolName: "grep_search", scope: "subagent" },
        { toolName: "repo_search", scope: "subagent" },
        { toolName: "run_tests", scope: "subagent" },
      ],
      refusalOutcome: "silent_fallback",
      requestedModel: "Qwen/Qwen3.8-27B",
      servedModel: "fallback-mini-7b",
    },
  ];

  await withMounted(
    <HarnessPresetSwitcherCard modelId="Qwen/Qwen3.8-27B" telemetryTurns={turns} />,
    ({ byTestId }) => {
      assert.equal(byTestId("harness-telemetry-cache-hit").textContent, "80.0%");
      assert.match(byTestId("harness-telemetry-subagent-share").textContent ?? "", /8 \/ 12 \(60\.0%\)/u);
      assert.match(byTestId("harness-telemetry-subagent-bloat").textContent ?? "", /Subagent call bloat/u);
      assert.equal(byTestId("harness-telemetry-refusal-blocked").textContent, "1 blocked");
      assert.equal(byTestId("harness-telemetry-refusal-fallback").textContent, "1 fallback");
      const fallbackAlert = byTestId("harness-telemetry-silent-fallback");
      assert.equal(fallbackAlert.getAttribute("role"), "alert");
      assert.match(fallbackAlert.textContent ?? "", /fallback-mini-7b/u);
      assert.match(byTestId("harness-telemetry-wall-p50").textContent ?? "", /1\.80 s/u);
    },
  );
});
