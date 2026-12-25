// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row 1634 (specs/video-long-windows.md, "Desktop"): Settings → Media → Create shows a windowed video
// job's plan, window count, every window's state and progress with the estimate, offers Retry for a
// failed windowed job (finished windows kept).
// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/mediaVideoWindows.row1634.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IMediaCreationService, MediaJobRecord, MediaRouteView } from "@orvlet/services";
import { MediaCreateTab } from "../src/settings/media/MediaCreateTab.js";
import { windowPlanText } from "../src/settings/media/MediaJobProgress.js";

const pause = () => new Promise((resolve) => setTimeout(resolve, 0));
const workspace = { workspacePath: "/projects/film" };
const route: MediaRouteView = {
  routeId: "local:command:ltx", kind: "local", provider: "LTX-Video (this Mac)", model: "Lightricks/LTX-Video-0.9.1", available: true,
  modalities: { video: { maxCount: 1, maxDurationSeconds: 30, acceptsInputAssets: false } },
};
const windows = (statuses: Array<"pending" | "running" | "done" | "failed">) => ({
  totalFrames: 81, fps: 24, windowFrames: 33, overlapFrames: 9, blendFrames: 9,
  items: statuses.map((status, index) => ({
    index, status, frames: 33, startFrame: index * 24, conditionFrames: index ? 9 : 0, seed: index, attempts: status === "pending" ? 0 : 1,
    ...(status === "done" ? { seconds: 61.2, sha256: "a".repeat(64) } : {}),
    ...(status === "failed" ? { error: "LTX-Video failed (exit 3): out of memory" } : {}),
  })),
});
const job = (patch: Partial<MediaJobRecord>): MediaJobRecord => ({
  version: 1, jobId: "11111111-1111-4111-8111-111111111111", workspaceIdentity: workspace.workspacePath, workspacePath: workspace.workspacePath,
  routeId: route.routeId, routeKind: "local", provider: route.provider, model: route.model, modality: "video", prompt: "a slow pan over a harbour",
  durationSeconds: 81 / 24, count: 1, settings: {}, state: "running", artifacts: [], history: [{ state: "queued", at: 1 }, { state: "running", at: 2 }],
  createdAt: 1, updatedAt: 2, ...patch,
});

test("the job list shows the window plan, each window and the estimate; Retry runs a failed windowed job again", async () => {
  let jobs: MediaJobRecord[] = [job({ progress: { percent: 47, estimatedSecondsRemaining: 95, step: "Window 2 of 3: step 12 of 30", windows: windows(["done", "running", "pending"]) } })];
  const submitted: unknown[] = [];
  const retried: unknown[] = [];
  const service = {
    listRoutes: async () => [route],
    list: async () => jobs,
    submit: async (request: unknown) => {
      submitted.push(request);
      return { ok: false as const, code: "empty-prompt" as const, message: "Not used." };
    },
    get: async () => null,
    refresh: async () => null,
    cancel: async () => null,
    retry: async (request: unknown) => {
      retried.push(request);
      return { ok: true as const, job: jobs[0]! };
    },
  } as unknown as IMediaCreationService;
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const q = (id: string) => container.querySelector<HTMLElement>(`[data-testid="${id}"]`);
  try {
    await act(async () => {
      root.render(<MediaCreateTab service={service} workspace={workspace} />);
      await pause();
      await pause();
    });
    assert.equal(q("media-job-window-plan")?.textContent, "Plan: 3 windows of 33 frames, overlap 9, crossfade 9 (81 frames at 24 fps)");
    assert.equal(q("media-job-window-plan")?.getAttribute("data-window-count"), "3");
    assert.equal(q("media-job-progress-line")?.textContent, "47% · 1 of 3 windows done · about 1 min 35 s left · Window 2 of 3: step 12 of 30");
    const rows = [...container.querySelectorAll<HTMLElement>('[data-testid="media-job-window"]')];
    assert.deepEqual(rows.map((row) => row.getAttribute("data-window-status")), ["done", "running", "pending"]);
    assert.match(rows[0]!.textContent ?? "", /^Window 1: frames 1–33 · seed 0 · done in 61 s$/u);
    assert.match(rows[1]!.textContent ?? "", /Window 2: frames 25–57, continues from the last 9 frames of window 1 · seed 1 · making/u);
    assert.equal(q("media-job-retry"), null, "a running job has no Retry");
    assert.ok(q("media-job-cancel"));

    // A failed window: the job stops there; Retry asks the Host to make only what is missing.
    jobs = [job({ state: "failed", message: "LTX-Video failed (exit 3): out of memory", progress: { percent: 32, estimatedSecondsRemaining: 122, windows: windows(["done", "failed", "pending"]) } })];
    await act(async () => {
      root.render(<MediaCreateTab service={{ ...service, list: async () => jobs } as IMediaCreationService} workspace={workspace} />);
      await pause();
      await pause();
    });
    assert.equal(q("media-job-progress-line")?.textContent, "Stopped at 32% · 1 of 3 windows done");
    assert.match(container.querySelectorAll<HTMLElement>('[data-testid="media-job-window"]')[1]!.textContent ?? "", /failed · LTX-Video failed \(exit 3\): out of memory/u);
    await act(async () => {
      q("media-job-retry")!.click();
      await pause();
    });
    assert.deepEqual(retried, [{ workspace, jobId: jobs[0]!.jobId }]);

    assert.equal(windowPlanText({ ...windows(["done"]), blendFrames: 0 }), "1 window of 33 frames, overlap 9, hard cut (81 frames at 24 fps)");
  } finally {
    await act(async () => root.unmount());
  }
});
