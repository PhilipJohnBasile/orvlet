// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row 2643 (specs/video-storyboards-row2643.md): Settings → Media → Storyboard UI tests proving
// story-to-shot planning, 2:00 cap indicator & over-cap blocking, interactive reordering (Move up /
// Move down + Alt+Arrow keyboard shortcut) before final join, per-shot regenerate, continuity
// lineage badges, cancel during generation, and final join order display.
// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/mediaStoryboardTab.row2643.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IVideoStoryboardService, StoryboardRouteView } from "@orvlet/services";
import {
  createInitialStoryboardShots,
  planStoryDeterministic,
  type StoryboardUpdateShotsRequest,
  type VideoStoryboard,
} from "@orvlet/shared";
import { MediaStoryboardTab } from "../src/settings/media/MediaStoryboardTab.js";

const pause = () => new Promise((resolve) => setTimeout(resolve, 0));
const workspace = { workspacePath: "/projects/film" };

const routes: StoryboardRouteView[] = [
  {
    routeId: "orvlet-local-synthetic",
    label: "Local synthetic storyboard renderer (FFmpeg, not a generative model)",
    kind: "local",
    model: "ffmpeg-synthetic-storyboard",
    generative: false,
    maxClipSeconds: 30,
    supportsLastFrameConditioning: true,
    available: true,
  },
];

function setInputValue(element: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto = element instanceof HTMLTextAreaElement ? testDom.window.HTMLTextAreaElement.prototype : testDom.window.HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  setter?.call(element, value);
  element.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
  element.dispatchEvent(new testDom.window.Event("change", { bubbles: true }));
}

test("plans shots from a story, reorders via buttons & Alt+Arrow before final join, enforces 2:00 cap, and renders lineage", async () => {
  const sha = (ch: string) => ch.repeat(64);
  let stored: VideoStoryboard | null = null;
  const updateCalls: StoryboardUpdateShotsRequest[] = [];
  const generateCalls: unknown[] = [];
  const joinCalls: unknown[] = [];
  let cancelCount = 0;

  const service: IVideoStoryboardService = {
    listRoutes: async () => routes,
    listPlannerModels: async () => ["local-chat-planner"],
    list: async () => (stored ? [stored] : []),
    get: async () => stored,
    plan: async (req) => {
      const planned = planStoryDeterministic(req.story, {
        targetDurationSeconds: req.targetDurationSeconds ?? 12,
      });
      stored = {
        schema: 1,
        id: "sb_ui0001",
        workspaceIdentity: workspace.workspacePath,
        title: req.title ?? planned.title,
        story: req.story,
        width: 512,
        height: 320,
        fps: 24,
        routeId: req.routeId ?? "orvlet-local-synthetic",
        plannerSource: "deterministic",
        status: "draft",
        shots: createInitialStoryboardShots(planned.shots),
        createdAt: "2026-11-20T00:00:00.000Z",
        updatedAt: "2026-11-20T00:00:00.000Z",
      };
      return { ok: true, storyboard: stored };
    },
    updateShots: async (req) => {
      updateCalls.push(req);
      assert.ok(stored);
      const prevById = new Map(stored.shots.map((shot) => [shot.id, shot]));
      stored = {
        ...stored,
        shots: req.shots.map((edit) => {
          const prev = prevById.get(edit.id);
          return prev
            ? { ...prev, ...edit }
            : {
                ...edit,
                status: "planned",
                continuity: { conditionedFromShotId: null, conditionedFromFramePath: null, conditionedFromFrameSha256: null },
              };
        }),
      };
      return { ok: true, storyboard: stored };
    },
    startGeneration: async (req) => {
      generateCalls.push(req);
      assert.ok(stored);
      stored = {
        ...stored,
        status: "ready",
        progressMessage: "All shots generated with last-frame continuity.",
        shots: stored.shots.map((shot, idx, all) => ({
          ...shot,
          status: "ready",
          clipPath: `.orvlet/storyboards/sb_ui0001/shots/${shot.id}/clip.mp4`,
          clipSha256: sha(String(idx + 1)),
          clipBytes: 2048,
          lastFramePath: `.orvlet/storyboards/sb_ui0001/shots/${shot.id}/last-frame.png`,
          lastFrameSha256: sha(String.fromCharCode(97 + idx)),
          continuity:
            idx === 0
              ? { conditionedFromShotId: null, conditionedFromFramePath: null, conditionedFromFrameSha256: null }
              : {
                  conditionedFromShotId: all[idx - 1]!.id,
                  conditionedFromFramePath: `.orvlet/storyboards/sb_ui0001/shots/${all[idx - 1]!.id}/last-frame.png`,
                  conditionedFromFrameSha256: sha(String.fromCharCode(97 + idx - 1)),
                },
        })),
      };
      return { ok: true, storyboard: stored };
    },
    joinClip: async (req) => {
      joinCalls.push(req);
      assert.ok(stored);
      stored = {
        ...stored,
        status: "ready",
        finalClip: {
          path: ".orvlet/storyboards/sb_ui0001/renders/final-abc.mp4",
          provenancePath: ".orvlet/storyboards/sb_ui0001/renders/final-abc.provenance.json",
          sha256: sha("f"),
          bytes: 8192,
          durationSeconds: stored.shots.reduce((sum, s) => sum + s.durationSeconds, 0),
          frames: 288,
          width: 512,
          height: 320,
          fps: 24,
          shotOrder: stored.shots.map((shot) => shot.id),
          shotClipSha256s: stored.shots.map((shot) => shot.clipSha256 ?? sha("0")),
          renderedAt: "2026-11-20T00:05:00.000Z",
        },
      };
      return { ok: true, storyboard: stored };
    },
    cancel: async () => {
      cancelCount += 1;
      assert.ok(stored);
      stored = { ...stored, status: "canceled", progressMessage: "Generation canceled; partial files were removed." };
      return { ok: true, storyboard: stored };
    },
    remove: async () => ({ ok: true }),
  };

  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const q = <T extends HTMLElement = HTMLElement>(id: string) => container.querySelector<T>(`[data-testid="${id}"]`);

  try {
    await act(async () => {
      root.render(<MediaStoryboardTab service={service} workspace={workspace} />);
      await pause();
      await pause();
    });

    // 1. Plan shots from a one-paragraph story
    const storyBox = q<HTMLTextAreaElement>("storyboard-story-input")!;
    await act(async () => {
      setInputValue(storyBox, "A red lantern flickers on a pier. A boat leaves the dock. Sunlight breaks over the lighthouse.");
      await pause();
    });
    await act(async () => {
      q("storyboard-plan-button")!.click();
      await pause();
      await pause();
    });

    const rows = () => [...container.querySelectorAll<HTMLElement>('[data-testid="storyboard-shot-row"]')];
    assert.equal(rows().length, 3);
    assert.deepEqual(rows().map((row) => row.getAttribute("data-shot-id")), ["shot-1", "shot-2", "shot-3"]);
    assert.match(q("storyboard-duration-budget")?.textContent ?? "", /0:12 \/ 2:00/);
    assert.equal(q("storyboard-duration-budget")?.getAttribute("data-over-cap"), "false");

    // 2. Generate all 3 shots sequentially -> continuity badges appear
    await act(async () => {
      q("storyboard-generate-button")!.click();
      await pause();
      await pause();
    });
    assert.equal(generateCalls.length, 1);
    assert.match(q("storyboard-shot-continuity-shot-1")?.textContent ?? "", /Opening shot/i);
    assert.match(q("storyboard-shot-continuity-shot-2")?.textContent ?? "", /Conditioned from Shot 1/i);
    assert.match(q("storyboard-shot-continuity-shot-3")?.textContent ?? "", /Conditioned from Shot 2/i);

    // 3. Reorder shot-3 up via Move up button, then up again via Alt+ArrowUp -> [shot-3, shot-1, shot-2]
    await act(async () => {
      q("storyboard-shot-up-shot-3")!.click();
      await pause();
      await pause();
    });
    assert.deepEqual(rows().map((row) => row.getAttribute("data-shot-id")), ["shot-1", "shot-3", "shot-2"]);

    const shot3Row = rows()[1]!;
    await act(async () => {
      shot3Row.dispatchEvent(new testDom.window.KeyboardEvent("keydown", { key: "ArrowUp", altKey: true, bubbles: true }));
      await pause();
      await pause();
    });
    assert.deepEqual(rows().map((row) => row.getAttribute("data-shot-id")), ["shot-3", "shot-1", "shot-2"]);
    assert.deepEqual(
      updateCalls.at(-1)?.shots.map((shot) => shot.id),
      ["shot-3", "shot-1", "shot-2"],
    );
    // Continuity warning is honestly surfaced after reordering generated shots.
    assert.equal(rows()[0]!.getAttribute("data-continuity-aligned"), "false");

    // 4. Per-shot regenerate calls startGeneration with the specific shotId
    await act(async () => {
      q("storyboard-shot-regenerate-shot-1")!.click();
      await pause();
      await pause();
    });
    assert.equal(generateCalls.length, 2);
    assert.equal((generateCalls[1] as { shotId?: string }).shotId, "shot-1");

    // 5. Join final clip in the new reordered order
    await act(async () => {
      q("storyboard-join-button")!.click();
      await pause();
      await pause();
    });
    assert.equal(joinCalls.length, 1);
    assert.match(q("storyboard-final-order")?.textContent ?? "", /shot-3 → shot-1 → shot-2/);
    assert.equal(q("storyboard-final-stale"), null);

    // Reordering AFTER join flags the previous final clip as stale (and test drag-and-drop reorder too).
    await act(async () => {
      q("storyboard-shot-down-shot-3")!.click();
      await pause();
      await pause();
    });
    assert.ok(q("storyboard-final-stale"), "reordering after join shows stale indicator");
    assert.deepEqual(rows().map((row) => row.getAttribute("data-shot-id")), ["shot-1", "shot-3", "shot-2"]);

    // HTML5 drag-and-drop moves shot at index 2 (shot-2) onto index 0 -> [shot-2, shot-1, shot-3].
    const dataTransfer = {
      effectAllowed: "move",
      dropEffect: "move",
      data: {} as Record<string, string>,
      setData(type: string, value: string) {
        this.data[type] = value;
      },
      getData(type: string) {
        return this.data[type] ?? "";
      },
    };
    const makeDragEvent = (type: string) =>
      Object.assign(new testDom.window.Event(type, { bubbles: true, cancelable: true }), { dataTransfer });
    await act(async () => {
      rows()[2]!.dispatchEvent(makeDragEvent("dragstart"));
      rows()[0]!.dispatchEvent(makeDragEvent("dragover"));
      rows()[0]!.dispatchEvent(makeDragEvent("drop"));
      await pause();
      await pause();
    });
    assert.deepEqual(rows().map((row) => row.getAttribute("data-shot-id")), ["shot-2", "shot-1", "shot-3"]);

    // 6. Duration cap >120 s disables Generate and Join with clear alert.
    for (const id of ["shot-1", "shot-3", "shot-2"]) {
      const input = q<HTMLInputElement>(`storyboard-shot-duration-${id}`)!;
      await act(async () => {
        setInputValue(input, "50");
        await pause();
      });
    }
    assert.equal(q("storyboard-duration-budget")?.getAttribute("data-over-cap"), "true");
    assert.ok(q("storyboard-validation-issues"));
    assert.equal((q<HTMLButtonElement>("storyboard-generate-button")!).disabled, true);
    assert.equal((q<HTMLButtonElement>("storyboard-join-button")!).disabled, true);

    // 6. Cancel button appears while generating and triggers service.cancel.
    stored = { ...stored!, status: "generating", activeShotId: "shot-1", progressMessage: "Generating shot 1/3…" };
    await act(async () => {
      root.render(<MediaStoryboardTab service={{ ...service, list: async () => [stored!] }} workspace={{ workspacePath: "/projects/film-2" }} />);
      await pause();
      await pause();
    });
    assert.ok(q("storyboard-cancel-button"), "Cancel button shown while generating");
    await act(async () => {
      q("storyboard-cancel-button")!.click();
      await pause();
    });
    assert.equal(cancelCount, 1);
  } finally {
    await act(async () => root.unmount());
  }
});
