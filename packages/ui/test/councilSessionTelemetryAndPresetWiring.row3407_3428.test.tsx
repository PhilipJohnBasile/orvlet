// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Rows 3407 & 3428: live WorkspaceCouncilHeaderSlot prompt-cache inspector + harness telemetry + preset persistence.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test, { after } from "node:test";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Emitter } from "@orvlet/rpc";
import type { IServiceAccessor } from "@orvlet/services";
import type {
  OrvletMessageWithParts,
  SessionDebugRound,
  SessionDebugSnapshot,
} from "@orvlet/shared";
import type { ConversationTopicWireCandidate } from "@orvlet/shared/orvlet-protocol-v4";
import { ServiceProvider } from "../src/hooks/useServices.js";
import {
  WorkspaceCouncilHeaderSlot,
  buildHarnessTelemetryTurnsFromSessionData,
  buildPromptCacheSummaryFromSessionData,
  clearPersistedHarnessPresets,
  readPersistedHarnessPreset,
  type WorkbenchCouncilRuntimeClient,
  type WorkbenchHubSnapshotView,
} from "../src/workbench-council/index.js";

after(() => testDom.window.close());

function createStubRuntimeClient(): WorkbenchCouncilRuntimeClient {
  return {
    async getWorkspaceSnapshot(scope): Promise<WorkbenchHubSnapshotView> {
      return {
        workspaceKey: scope.workspaceIdentity?.trim() || scope.workspacePath,
        revision: 0,
        powerAndFleet: {
          lastPowerDecision: null,
          lastFleetPlan: null,
          lastTerminalFidelity: null,
          activeModelRoute: null,
        },
      };
    },
    subscribe() {
      return () => {};
    },
  };
}

function makeDebugRound(overrides: Partial<SessionDebugRound> & { requestIndex: number }): SessionDebugRound {
  return {
    eventKey: `ev-${overrides.requestIndex}`,
    requestId: `req-${overrides.requestIndex}`,
    turnId: `turn-${overrides.requestIndex + 1}`,
    recordedAt: 1_000 + overrides.requestIndex * 1_000,
    usage: {
      inputTokens: 1000,
      cachedInputTokens: 0,
      outputTokens: 120,
      reasoningTokens: 0,
    },
    hitRate: 0,
    generationDurationMs: 600,
    tokensPerSecond: 200,
    timing: {
      firstEventMs: 100,
      firstContentMs: 250,
      durationMs: 850,
    },
    ...overrides,
  };
}

function makeAssistantMessage(params: {
  id: string;
  input: number;
  cached: number;
  output: number;
  created: number;
  completed: number;
  modelId?: string;
  providerId?: string;
  tools?: Array<{ name: string; subagent?: boolean }>;
  error?: Record<string, unknown>;
}): OrvletMessageWithParts {
  return {
    info: {
      messageId: params.id,
      sessionId: "task-live",
      role: "assistant",
      time: { created: params.created, completed: params.completed },
      parentMessageId: `user-${params.id}`,
      agent: "build",
      model: {
        providerId: params.providerId ?? "orvlet-engine",
        modelId: params.modelId ?? "qwen3-32b",
      },
      path: { cwd: "/repo/live", root: "/repo/live" },
      cost: 0,
      tokens: {
        input: params.input,
        output: params.output,
        reasoning: 0,
        cache: { read: params.cached, write: 0 },
      },
      ...(params.error ? { error: params.error } : {}),
    },
    parts: (params.tools ?? []).map((tool, index) => ({
      partId: `${params.id}-part-${index}`,
      sessionId: "task-live",
      messageId: params.id,
      type: "tool" as const,
      callId: `call-${params.id}-${index}`,
      tool: tool.name,
      state: {
        status: "completed" as const,
        input: {},
        output: "ok",
        title: tool.name,
        metadata: {},
        startedAt: params.created + 10,
        completedAt: params.created + 50,
      },
      ...(tool.subagent ? { metadata: { subagent: true } } : {}),
    })),
  };
}

async function flushAsync() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 30));
  });
}

test("rows 3407 & 3428: pure projections derive prompt cache break summary and harness telemetry from live session data", () => {
  const singleRound = [makeDebugRound({ requestIndex: 0 })];
  assert.equal(buildPromptCacheSummaryFromSessionData({ rounds: singleRound, messages: [] }), undefined);

  const twoRounds = [
    makeDebugRound({
      requestIndex: 0,
      usage: { inputTokens: 1000, cachedInputTokens: 0, outputTokens: 100 },
      hitRate: 0,
    }),
    makeDebugRound({
      requestIndex: 1,
      usage: { inputTokens: 1200, cachedInputTokens: 600, outputTokens: 150 },
      hitRate: 0.5,
      cacheMissCause: "system_or_tools_changed",
    }),
  ];
  const summary = buildPromptCacheSummaryFromSessionData({ rounds: twoRounds, messages: [] });
  assert.ok(summary);
  assert.equal(summary.reports.length, 1);
  assert.equal(summary.reports[0]?.cause, "tools_schema_mutation");
  assert.equal(summary.reports[0]?.firstDivergenceIndex, 600);
  assert.equal(summary.reports[0]?.wastedReprefillTokens, 400);
  assert.equal(summary.reports[0]?.cacheHitRatio, 0.5);

  const messages = [
    makeAssistantMessage({
      id: "m1",
      input: 1000,
      cached: 0,
      output: 100,
      created: 1000,
      completed: 2200,
      tools: [{ name: "read_file" }, { name: "Agent", subagent: true }],
    }),
    makeAssistantMessage({
      id: "m2",
      input: 1200,
      cached: 600,
      output: 150,
      created: 3000,
      completed: 4400,
      tools: [{ name: "edit_file" }],
    }),
  ];
  const telemetryTurns = buildHarnessTelemetryTurnsFromSessionData({
    rounds: twoRounds,
    networkEntries: [],
    messages,
    presetId: "structured-tools",
  });
  assert.equal(telemetryTurns.length, 2);
  assert.equal(telemetryTurns[0]?.toolCalls.length, 2);
  assert.equal(telemetryTurns[0]?.toolCalls[0]?.scope, "main");
  assert.equal(telemetryTurns[0]?.toolCalls[1]?.scope, "subagent");
  assert.equal(telemetryTurns[1]?.cachedInputTokens, 600);
});

test("rows 3407 & 3428: WorkspaceCouncilHeaderSlot wires live prompt cache inspector, harness telemetry summary, and persistent harness preset selection without App props", async () => {
  clearPersistedHarnessPresets();

  const frameEmitter = new Emitter<ConversationTopicWireCandidate>();
  let currentRounds: SessionDebugRound[] = [
    makeDebugRound({
      requestIndex: 0,
      usage: { inputTokens: 1000, cachedInputTokens: 0, outputTokens: 120 },
      hitRate: 0,
    }),
  ];
  let currentMessages: OrvletMessageWithParts[] = [
    makeAssistantMessage({
      id: "msg-1",
      input: 1000,
      cached: 0,
      output: 120,
      created: 1000,
      completed: 2000,
      tools: [{ name: "read_file" }],
    }),
  ];

  const services = {
    orvletAgentService: {
      async readSessionDebug(): Promise<SessionDebugSnapshot> {
        return {
          sessionId: "task-live",
          rounds: currentRounds,
          networkEntries: [],
          cache: {
            hitRateRequestCount: currentRounds.length,
            totalInputTokens: currentRounds.reduce((acc, r) => acc + (r.usage.inputTokens ?? 0), 0),
            totalCacheReadTokens: currentRounds.reduce((acc, r) => acc + (r.usage.cachedInputTokens ?? 0), 0),
            hitRate: 0.5,
          },
        };
      },
      async readSessionMessages(): Promise<OrvletMessageWithParts[]> {
        return currentMessages;
      },
      onDynamicConversationFrame: () => frameEmitter.event,
    },
  } as unknown as IServiceAccessor;

  const runtimeClient = createStubRuntimeClient();
  const container = testDom.window.document.createElement("div");
  testDom.window.document.body.append(container);
  let root: Root = createRoot(container);

  const renderSlot = (workspacePath: string, workspaceIdentity?: string) =>
    act(async () => {
      root.render(
        <ServiceProvider services={services}>
          <WorkspaceCouncilHeaderSlot
            workspace={{
              workspacePath,
              ...(workspaceIdentity ? { workspaceIdentity } : {}),
            }}
            runtimeClient={runtimeClient}
            activeSessionId="task-live"
          />
        </ServiceProvider>,
      );
    });

  try {
    // 1. Mount like App.tsx (no promptTurns / promptCacheSummary / telemetryTurns / telemetryReport props).
    await renderSlot("/repo/live");
    await flushAsync();

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="workspace-council-drawer-toggle"]')?.click();
    });

    // With 1 turn only, PromptCacheBreakInspectorPanel cleanly shows empty state.
    assert.match(container.textContent ?? "", /No consecutive turns to inspect/u);

    // 2. Second turn finishes and emits a v4 conversation frame -> cache inspector & harness telemetry populate live!
    currentRounds = [
      ...currentRounds,
      makeDebugRound({
        requestIndex: 1,
        usage: { inputTokens: 1500, cachedInputTokens: 750, outputTokens: 180 },
        hitRate: 0.5,
        cacheMissCause: "system_or_tools_changed",
      }),
    ];
    currentMessages = [
      ...currentMessages,
      makeAssistantMessage({
        id: "msg-2",
        input: 1500,
        cached: 750,
        output: 180,
        created: 3000,
        completed: 4500,
        tools: [{ name: "edit_file" }, { name: "Agent", subagent: true }],
      }),
    ];

    await act(async () => {
      frameEmitter.fire({
        wireVersion: 1,
        kind: "complete",
        logicalFrameId: "frame-2",
        logicalFrameOrdinal: 2,
        topic: "conversation/task-live",
        subscriptionId: "sub-1",
        frame: {
          kind: "delta",
          delta: { op: "state.updated" },
        },
      });
    });
    await flushAsync();

    // PromptCacheBreakInspectorPanel now shows live consecutive turn data!
    assert.equal(/No consecutive turns to inspect/u.test(container.textContent ?? ""), false);
    assert.equal(
      container.querySelector('[data-testid="prompt-cache-cause-badge"]')?.getAttribute("data-cause"),
      "tools_schema_mutation",
    );
    assert.match(
      container.querySelector('[data-testid="prompt-cache-divergence-index"]')?.textContent ?? "",
      /Token #750/u,
    );
    assert.match(
      container.querySelector('[data-testid="prompt-cache-active-hit-ratio"]')?.textContent ?? "",
      /50\.0%/u,
    );

    // Switch to Harness Presets tab -> harness-telemetry-summary renders live tool & cache telemetry!
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="workbench-tab-presets"]')?.click();
    });
    const telemetrySummary = container.querySelector('[data-testid="harness-telemetry-summary"]');
    assert.ok(telemetrySummary, "harness-telemetry-summary must render from live session turns");
    assert.equal(
      container.querySelector('[data-testid="harness-preset-model-id"]')?.textContent,
      "orvlet-engine/qwen3-32b",
    );
    assert.match(
      container.querySelector('[data-testid="harness-telemetry-subagent-share"]')?.textContent ?? "",
      /2 \/ 1/u,
    );

    // 3. Select a harness preset ("minimal-shell") -> persists across unmount/remount reload!
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="harness-preset-option-minimal-shell"]')?.click();
    });
    assert.equal(
      container.querySelector('[data-testid="harness-preset-switcher-card"]')?.getAttribute("data-active-preset"),
      "minimal-shell",
    );
    assert.equal(readPersistedHarnessPreset("/repo/live"), "minimal-shell");

    // Simulated reload: unmount and mount fresh WorkspaceCouncilHeaderSlot for same workspace.
    await act(async () => {
      root.unmount();
    });
    root = createRoot(container);
    await renderSlot("/repo/live");
    await flushAsync();
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="workspace-council-drawer-toggle"]')?.click();
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="workbench-tab-presets"]')?.click();
    });
    assert.equal(
      container.querySelector('[data-testid="harness-preset-switcher-card"]')?.getAttribute("data-active-preset"),
      "minimal-shell",
      "persisted harness preset must survive reload",
    );

    // 4. Remote workspace with same path stays isolated (does not inherit local preset or local agent feed).
    await act(async () => {
      root.unmount();
    });
    root = createRoot(container);
    await renderSlot("/repo/live", "remote:ssh:studio:/repo/live");
    await flushAsync();
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="workspace-council-drawer-toggle"]')?.click();
    });
    assert.match(
      container.textContent ?? "",
      /No consecutive turns to inspect/u,
      "remote workspace must not read Local Host agent service",
    );
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="workbench-tab-presets"]')?.click();
    });
    assert.equal(
      container.querySelector('[data-testid="harness-preset-switcher-card"]')?.getAttribute("data-active-preset"),
      "structured-tools",
      "remote workspace must not inherit local workspace preset",
    );
  } finally {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    frameEmitter.dispose();
    clearPersistedHarnessPresets();
  }
});
