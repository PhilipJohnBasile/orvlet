// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Run (from packages/ui): pnpm exec tsx --test test/mediaCreateRoutes.row1565.test.tsx
// specs/media-tool-routes.md, "Settings → Media" and "Open image generator tool routes (row 2990)":
// where a route runs, what leaves this Mac, and the Create-tab UI wiring for Bonsai Image, GLM-Image and HunyuanImage 3.0.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IPlatformService } from "@orvlet/shared";
import type { IMediaCreationService, IServiceAccessor, MediaJobRecord, MediaRouteView, SubmitMediaJobInput } from "@orvlet/services";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { MediaCreateTab, describeMediaRoute, routePlace, uploadDescription } from "../src/settings/media/MediaCreateTab.js";

const pause = () => new Promise((resolve) => setTimeout(resolve, 0));
const base = { model: "m", modalities: {}, available: true } as const;

test("a route says whether it runs on this Mac, on the user's runner or in two stages", () => {
  const local: MediaRouteView = { ...base, routeId: "local:tool:ace", kind: "local", provider: "ACE-Step (this Mac)" };
  const runner: MediaRouteView = { ...base, routeId: "runner:video", kind: "external", provider: "CogVideoX (runner box)", runnerIdentity: "ssh://box/~/media", estimatedCostPerRequest: 0 };
  const hybrid: MediaRouteView = {
    ...base, routeId: "hybrid:h", kind: "hybrid", provider: "Still then motion", runnerIdentity: "ssh://box/~/media", estimatedCostPerRequest: 0,
    stages: [
      { routeId: "local:orvlet-engine-image", kind: "local", provider: "Orvlet Engine images", model: "flux", modality: "image" },
      { routeId: "runner:video", kind: "external", provider: "CogVideoX (runner box)", model: "cog", modality: "video" },
    ],
  };
  const hosted: MediaRouteView = { ...base, routeId: "x", kind: "external", provider: "Example API", estimatedCostPerRequest: 2, costUnit: "credit" };
  assert.equal(routePlace(local), "on this Mac");
  assert.equal(routePlace(runner), "on your runner ssh://box/~/media");
  assert.equal(routePlace(hybrid), "stage 1 on this Mac (Orvlet Engine images), stage 2 on ssh://box/~/media");
  assert.equal(routePlace(hosted), "external service");
  assert.equal(uploadDescription(runner, true), "ssh://box/~/media receives the prompt and the reference file over SSH. It runs on a machine you own; Orvlet bills nothing.");
  assert.equal(uploadDescription(hybrid, true), "ssh://box/~/media receives the prompt and what stage 1 makes on this Mac (your reference file stays here) over SSH. It runs on a machine you own; Orvlet bills nothing.");
  assert.equal(uploadDescription(hosted, false), "Example API receives the prompt. Estimated cost 2 credit per request.");
});

test("Row 2990: MediaCreateTab wires Bonsai Image, GLM-Image and HunyuanImage 3.0 metadata, size-multiple validation and job submission", async () => {
  testDom.window.HTMLElement.prototype.scrollIntoView = () => {};
  const openRoutes: MediaRouteView[] = [
    {
      routeId: "local:tool:bonsai-image",
      kind: "local",
      provider: "Bonsai Image ternary 4B (MLX 2-bit) (this Mac)",
      model: "prism-ml/bonsai-image-ternary-4B-mlx-2bit",
      license: "Apache-2.0",
      modalities: { image: { maxCount: 1, acceptsInputAssets: false } },
      available: true,
    },
    {
      routeId: "local:tool:glm-image",
      kind: "local",
      provider: "GLM-Image (bf16 MPS) (this Mac)",
      model: "zai-org/GLM-Image",
      license: "MIT",
      modalities: { image: { maxCount: 1, acceptsInputAssets: false } },
      available: true,
    },
    {
      routeId: "local:tool:hunyuan-image",
      kind: "local",
      provider: "HunyuanImage 3.0 (nf4 MLX) (this Mac)",
      model: "tencent/HunyuanImage-3.0",
      license: "Tencent Hunyuan Community License",
      modalities: { image: { maxCount: 1, acceptsInputAssets: false } },
      available: true,
    },
  ];
  assert.match(describeMediaRoute(openRoutes[0]!), /standard lane, default 1024x1024, 4 steps, multiples of 16/u);
  assert.match(describeMediaRoute(openRoutes[1]!), /exclusive lane, default 512x512, 30 steps, multiples of 32/u);
  assert.match(describeMediaRoute(openRoutes[2]!), /exclusive lane, default 1024x1024, 14 steps, multiples of 16/u);

  const submitted: SubmitMediaJobInput[] = [];
  const jobs: MediaJobRecord[] = [];
  const service = {
    listRoutes: async () => openRoutes,
    list: async () => [...jobs],
    submit: async (input: SubmitMediaJobInput) => {
      submitted.push(input);
      const job: MediaJobRecord = {
        jobId: `job-${submitted.length}`,
        workspacePath: input.workspace.workspacePath,
        workspaceIdentity: input.workspace.workspacePath,
        routeId: input.routeId,
        routeKind: "local",
        provider: openRoutes.find((r) => r.routeId === input.routeId)?.provider ?? input.routeId,
        model: openRoutes.find((r) => r.routeId === input.routeId)?.model ?? "model",
        modality: input.modality,
        prompt: input.prompt,
        count: input.count ?? 1,
        settings: input.settings ?? {},
        inputAssets: [],
        state: "succeeded",
        createdAt: "2026-11-23T00:00:00Z",
        updatedAt: "2026-11-23T00:00:01Z",
        artifacts: [
          {
            id: "a1",
            path: `.orvlet/media/job-${submitted.length}/image-1-seed-${input.settings?.seed ?? 0}.png`,
            mime: "image/png",
            bytes: 128,
            sha256: "abcdef0123456789".repeat(4),
          },
        ],
        history: [{ state: "queued", at: "2026-11-23T00:00:00Z" }, { state: "succeeded", at: "2026-11-23T00:00:01Z" }],
      };
      jobs.unshift(job);
      return { ok: true as const, job };
    },
  } as unknown as IMediaCreationService;

  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const platform = {} as unknown as IPlatformService;
  const services = {
    providerSettingsService: {
      listOrvletEngineModels: async () => [],
    },
  } as unknown as IServiceAccessor;
  try {
    await act(async () => {
      root.render(
        <ServiceProvider services={services}>
          <PlatformProvider platform={platform}>
            <MediaCreateTab service={service} workspace={{ workspacePath: "/tmp/proj" }} />
          </PlatformProvider>
        </ServiceProvider>,
      );
      await pause();
      await pause();
    });

    // Select GLM-Image route
    const trigger = container.querySelector<HTMLElement>('[data-testid="media-route-select"]')!;
    await act(async () => {
      trigger.dispatchEvent(new testDom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    const option = [...testDom.window.document.querySelectorAll<HTMLElement>('[role="option"]')].find((el) =>
      (el.textContent ?? "").includes("GLM-Image"),
    )!;
    await act(async () => {
      option.dispatchEvent(new testDom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      await pause();
    });

    assert.match(container.textContent ?? "", /multiples of 32/u);
    const setField = async (testId: string, value: string) => {
      const el = container.querySelector<HTMLInputElement | HTMLTextAreaElement>(`[data-testid="${testId}"]`)!;
      const proto = el instanceof testDom.window.HTMLTextAreaElement
        ? testDom.window.HTMLTextAreaElement.prototype
        : testDom.window.HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
      await act(async () => {
        setter?.call(el, value);
        el.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
        el.dispatchEvent(new testDom.window.Event("change", { bubbles: true }));
        await pause();
      });
    };

    await setField("media-prompt", "a red kettle on a wooden table");
    await setField("media-count", "9");
    const countInput = container.querySelector<HTMLInputElement>('[data-testid="media-count"]')!;
    assert.equal(countInput.value, "1", "count input must clamp to route capability.maxCount");
    await setField("media-size", "528x528");
    await setField("media-seed", "7");

    const submitBtn = container.querySelector<HTMLButtonElement>('[data-testid="media-submit"]')!;
    await act(async () => {
      submitBtn.click();
      await pause();
    });
    assert.match(container.querySelector('[data-testid="media-error"]')?.textContent ?? "", /multiples of 32/u);
    assert.equal(submitted.length, 0);

    await setField("media-size", "512x512");
    await act(async () => {
      submitBtn.click();
      await pause();
      await pause();
    });
    assert.equal(submitted.length, 1);
    assert.equal(submitted[0]?.routeId, "local:tool:glm-image");
    assert.equal(submitted[0]?.count, 1);
    assert.deepEqual(submitted[0]?.settings, { size: "512x512", seed: 7 });
    assert.match(container.querySelector('[data-testid="media-job-artifact"]')?.textContent ?? "", /image-1-seed-7\.png/u);
  } finally {
    await act(async () => root.unmount());
  }
});
