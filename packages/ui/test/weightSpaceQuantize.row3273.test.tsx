// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// UI test for Weight-Space Programming QUANTIZE (WSP-KLD) mode (row 3273).
// Run from packages/ui with: pnpm exec tsx --test test/weightSpaceQuantize.row3273.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import type { IPlatformService } from "@orvlet/shared";
import type { WeightFileView, WeightSpaceRequest, WeightSpaceResponse } from "@orvlet/shared/weight-space";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { WeightSpaceSection } from "../src/settings/weight-space/WeightSpaceSection.js";

const INSPECTION: WeightFileView = {
  path: "/tmp/models/tiny.safetensors",
  fileName: "tiny.safetensors",
  directory: "/tmp/models",
  format: "safetensors",
  bytes: 4096,
  updatedAt: "2026-11-21T03:00:00.000Z",
  sha256: "a".repeat(64),
  tensorCount: 3,
  parameterCount: 2112,
  dtypes: [{ dtype: "BF16", tensors: 3, elements: 2112 }],
  tensors: [
    {
      name: "model.embed_tokens.weight",
      dtype: "BF16",
      shape: [16, 64],
      elements: 1024,
      bytes: 2048,
      rows: 16,
      columns: 64,
      sampleRows: [{ row: 0, values: [0.1, -0.2] }],
      stats: { min: -1.5, max: 1.5, mean: 0, absMean: 0.12, sampled: 1024 },
      sampled: true,
    },
    {
      name: "model.layers.0.mlp.up_proj.weight",
      dtype: "BF16",
      shape: [16, 64],
      elements: 1024,
      bytes: 2048,
      rows: 16,
      columns: 64,
      sampleRows: [{ row: 0, values: [0.02, 0.01] }],
      stats: { min: -0.2, max: 0.2, mean: 0, absMean: 0.05, sampled: 1024 },
      sampled: true,
    },
  ],
  omittedTensors: 0,
  metadata: { format: "pt" },
  model: { architecture: "LlamaForCausalLM", hiddenSize: 64, layers: 1 },
  forwardable: false,
};

test("WeightSpaceSection QUANTIZE (WSP-KLD) mode runs search, shows KLD delta vs uniform baseline, and verifies receipt offline", async () => {
  const requests: WeightSpaceRequest[] = [];
  let fetches = 0;
  const priorFetch = globalThis.fetch;
  globalThis.fetch = (() => {
    fetches += 1;
    throw new Error("Unexpected network call");
  }) as typeof fetch;

  const platform = {
    async weightSpace(request: WeightSpaceRequest): Promise<WeightSpaceResponse> {
      requests.push(request);
      if (request.op === "inspect") return { ok: true, inspection: INSPECTION };
      if (request.op === "quantizeKld") {
        return {
          ok: true,
          quantizeKld: {
            receiptPath: "/tmp/workspace/.orvlet/weight-space/receipts/20261121T030000Z-quantize-kld.json",
            receipt: {
              version: 1,
              kind: "wsp-kld-quantization",
              createdAt: "2026-11-21T03:00:00.000Z",
              source: { path: INSPECTION.path, sha256: INSPECTION.sha256, bytes: 4096, tensorCount: 2, parameterCount: 2048 },
              calibrationSet: request.calibrationSet,
              targetBpw: request.targetBpw,
              stepCap: request.stepCap,
              stepsExecuted: 6,
              acceptedSteps: 2,
              baseline: { kld: 0.042, maxPositionKld: 0.06, top1Agreement: 0.83, positions: 12, averageBpw: 4.5 },
              best: {
                kld: 0.021,
                maxPositionKld: 0.03,
                top1Agreement: 0.92,
                positions: 12,
                averageBpw: 4.5,
                kldImprovement: 0.021,
                kldReductionPct: 50,
              },
              beatUniformBaseline: true,
              integrity: { ok: true, checkedTensors: 2, quantizedTensors: 2, keptTensors: 0, mismatches: [] },
              recipe: {
                version: 1,
                targetBpw: request.targetBpw,
                defaultBits: 4,
                defaultGroupSize: 64,
                averageBpw: 4.5,
                totalParameters: 2048,
                quantizableParameters: 2048,
                allocations: [
                  { name: "model.embed_tokens.weight", dtype: "BF16", shape: [16, 64], elements: 1024, quantizable: true, keep: false, bits: 5, groupSize: 64, rebalanceScale: 0.94, effectiveBpw: 5.5, sensitivity: 3.2 },
                  { name: "model.layers.0.mlp.up_proj.weight", dtype: "BF16", shape: [16, 64], elements: 1024, quantizable: true, keep: false, bits: 3, groupSize: 64, rebalanceScale: 1.0, effectiveBpw: 3.5, sensitivity: 0.8 },
                ],
              },
              history: [
                { step: 0, action: "baseline", description: "Uniform 4-bit baseline (g64)", candidateKld: 0.042, bestKldAfter: 0.042, averageBpw: 4.5, accepted: true, reason: "Verified uniform baseline" },
                { step: 1, action: "bit-rebalance", description: "Raise embed_tokens 4b->5b, lower up_proj 4b->3b", candidateKld: 0.021, bestKldAfter: 0.021, averageBpw: 4.5, accepted: true, reason: "Accepted (-0.021000 vs baseline)" },
              ],
              receiptHash: "b".repeat(64),
              signature: { algorithm: "ed25519", publicKey: "pk", value: "sig", keyId: "0123456789abcdef" },
            },
          },
        };
      }
      if (request.op === "verify") {
        return { ok: true, verification: { ok: true, keyId: "0123456789abcdef", receiptHash: "b".repeat(64) } };
      }
      return { ok: false, error: "Unexpected op" };
    },
  } as unknown as IPlatformService;

  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(
        createElement(PlatformProvider, {
          platform,
          children: createElement(WeightSpaceSection, { workspacePath: "/tmp/workspace" }),
        }),
      );
    });

    const input = container.querySelector<HTMLInputElement>('[data-testid="weight-space-file"]')!;
    const setter = Object.getOwnPropertyDescriptor(testDom.window.HTMLInputElement.prototype, "value")!.set!;
    await act(async () => {
      setter.call(input, INSPECTION.path);
      input.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
    });
    const loadBtn = container.querySelector<HTMLButtonElement>('[data-testid="weight-space-load"]')!;
    await act(async () => {
      loadBtn.click();
    });

    const quantizeTab = container.querySelector<HTMLButtonElement>('[data-testid="weight-space-mode-quantize"]')!;
    assert.ok(quantizeTab, "Quantize (WSP-KLD) tab is rendered");
    await act(async () => {
      quantizeTab.dispatchEvent(new testDom.window.MouseEvent("mousedown", { bubbles: true, button: 0 }));
      quantizeTab.click();
    });

    const runBtn = container.querySelector<HTMLButtonElement>('[data-testid="wsp-kld-run"]')!;
    assert.ok(runBtn, "Run KLD search button is rendered");
    await act(async () => {
      runBtn.click();
    });

    assert.ok(requests.some((r) => r.op === "quantizeKld" && r.targetBpw === 4 && r.stepCap === 12));
    assert.match(container.querySelector('[data-testid="wsp-kld-delta"]')?.textContent ?? "", /-50\.0% vs uniform/u);
    assert.equal(container.querySelector('[data-testid="wsp-kld-baseline-kld"]')?.textContent, "0.042000");
    assert.equal(container.querySelector('[data-testid="wsp-kld-best-kld"]')?.textContent, "0.021000");
    assert.match(container.querySelector('[data-testid="wsp-kld-integrity"]')?.textContent ?? "", /0 mismatches/u);

    const verifyBtn = container.querySelector<HTMLButtonElement>('[data-testid="wsp-kld-verify-receipt"]')!;
    await act(async () => {
      verifyBtn.click();
    });
    assert.match(container.querySelector('[data-testid="wsp-kld-verification"]')?.textContent ?? "", /Verified with key 0123456789abcdef/u);
    assert.equal(fetches, 0);
  } finally {
    await act(async () => root.unmount());
    globalThis.fetch = priorFetch;
  }
});
