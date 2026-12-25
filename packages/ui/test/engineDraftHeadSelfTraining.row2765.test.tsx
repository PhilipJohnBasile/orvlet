// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --experimental-test-module-mocks --test packages/ui/test/engineDraftHeadSelfTraining.row2765.test.tsx
// Row 2765 (specs/orvlet-engine-self-trained-draft-head.md): Settings opt-out toggle, live status
// summary (corpus samples, rounds, acceptance delta, active draft head), and Reset/Remove action.
import "./domGlobals.js";
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { OrvletEngineDraftHeadSelfTrainingStatus, OrvletEngineSupervisorState } from "@orvlet/shared";

const settingsValue: { orvletEngineDraftHeadSelfTraining?: boolean } = {};
const settingUpdates: Array<{ orvletEngineDraftHeadSelfTraining?: boolean }> = [];
const resetCalls: Array<string | undefined> = [];
let nextResetState: OrvletEngineSupervisorState = { process: "running", generation: 1 };

mock.module(new URL("../src/hooks/useSettingService.ts", import.meta.url), {
  namedExports: {
    ...await import("../src/hooks/useSettingService.js"),
    useSettings: () => ({
      settings: settingsValue,
      update: async (patch: { orvletEngineDraftHeadSelfTraining?: boolean }) => {
        settingUpdates.push(patch);
        settingsValue.orvletEngineDraftHeadSelfTraining = patch.orvletEngineDraftHeadSelfTraining;
      },
    }),
    useOptionalSettingsSnapshot: () => settingsValue,
    useOptionalSettingsUpdate: () => async () => undefined,
    useRecentProjects: () => ({ projects: [], setProjects: () => undefined }),
  },
});

mock.module(new URL("../src/hooks/useServices.tsx", import.meta.url), {
  namedExports: {
    useServices: () => ({
      providerSettingsService: {
        resetOrvletEngineDraftHeadSelfTraining: async (model?: string) => {
          resetCalls.push(model);
          return {
            state: nextResetState,
            reset: { removedArtifacts: 1, clearedSamples: 14 },
          };
        },
      },
    }),
    useOptionalServices: () => null,
    ServiceProvider: ({ children }: { children: React.ReactNode }) => children,
  },
});

const { EngineDraftHeadSelfTraining } = await import(
  "../src/settings/local-models/EngineDraftHeadSelfTraining.js"
);

const pause = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
const q = (id: string) => document.querySelector(`[data-testid="${id}"]`) as HTMLElement | null;

test("renders opt-out toggle (default on), acceptance status, and Reset/Remove action", async () => {
  const status: OrvletEngineDraftHeadSelfTrainingStatus = {
    enabled: true,
    state: "idle",
    modelId: "qwen3-4b",
    checkpointIdentity: "mlx:/models/qwen3-4b@sha",
    supported: true,
    corpusSamples: 14,
    corpusTokens: 2450,
    corpusDiskBytes: 12_288,
    roundsCompleted: 3,
    baselineAcceptance: 0.125,
    shippedAcceptance: 0.45,
    acceptanceDelta: 0.325,
    lastRoundAcceptance: 0.45,
    activeDraftHead: true,
    verificationMode: "batched",
    liveProposed: 100,
    liveAccepted: 47,
    storedCheckpoints: 1,
    storedDiskBytes: 65_536,
  };

  let receivedState: OrvletEngineSupervisorState | undefined;
  const host = document.getElementById("root")!;
  const root = createRoot(host);
  await act(async () => {
    root.render(
      <EngineDraftHeadSelfTraining
        status={status}
        onState={(next) => {
          receivedState = next;
        }}
      />,
    );
  });
  await pause();

  const toggle = q("engine-draft-head-self-training-toggle") as HTMLButtonElement;
  assert.ok(toggle, "opt-out switch renders");
  assert.equal(toggle.getAttribute("aria-checked"), "true", "enabled by default (opt-out)");

  const statusBlock = q("engine-draft-head-self-training-status");
  assert.ok(statusBlock, "status telemetry renders");
  const statusText = statusBlock.textContent ?? "";
  assert.match(statusText, /14 samples/u);
  assert.match(statusText, /2,450 tokens/u);
  assert.match(statusText, /Rounds:\s*3/u);
  assert.match(statusText, /12\.5% → 45\.0% \(\+32\.5%\)/u);
  assert.match(statusText, /47\.0% \(47\/100\)/u);
  assert.match(statusText, /Active head:\s*batched/u);

  // Toggling off writes explicit opt-out false.
  await act(async () => { toggle.click(); });
  await pause();
  assert.deepEqual(settingUpdates, [{ orvletEngineDraftHeadSelfTraining: false }]);

  // Clicking Clear learned drafter invokes reset and reports base weights untouched.
  const resetButton = q("engine-draft-head-self-training-reset") as HTMLButtonElement;
  assert.ok(resetButton);
  await act(async () => { resetButton.click(); });
  await pause();
  const { useConfirmDialogStore } = await import("../src/store/confirmDialogStore.js");
  assert.equal(resetCalls.length, 0);
  assert.equal(useConfirmDialogStore.getState().pendingRequest?.confirmVariant, "destructive");
  await act(async () => useConfirmDialogStore.getState().settleConfirmation(true));
  assert.equal(resetCalls.length, 1);
  assert.equal(receivedState, nextResetState);
  const notice = q("engine-draft-head-self-training-notice")?.textContent ?? "";
  assert.match(notice, /Removed 1 learned draft-head checkpoint/u);
  assert.match(notice, /cleared 14 corpus samples/u);
  assert.match(notice, /Base model weights were untouched/u);

  await act(async () => { root.unmount(); });
});
