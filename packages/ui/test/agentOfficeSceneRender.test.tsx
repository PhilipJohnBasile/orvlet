// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/agentOfficeSceneRender.test.tsx
// specs/agent-office.md, "Scene": the canvas is decoration; every seated occupant is a focusable
// button with a text alternative and its real station, and nothing animates with motion off.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { AgentOfficeScene } from "../src/app-shell/AgentOfficeScene.js";
import type { AgentOfficeOccupant } from "../src/app-shell/agentOfficeModel.js";

const document = testDom.window.document;

const occupant = (partial: Partial<AgentOfficeOccupant> & Pick<AgentOfficeOccupant, "key" | "name">): AgentOfficeOccupant => ({
  source: "subagent",
  role: "Subagent",
  zone: "working",
  statusText: "Working",
  color: "#3c82f6",
  station: "desk",
  emote: "...",
  ...partial,
});

test("seated occupants are accessible buttons over a decorative canvas; motion off requests no frames", async () => {
  const container = document.getElementById("root")!;
  const root = createRoot(container);
  const selected: string[] = [];
  let frames = 0;
  const originalRaf = testDom.window.requestAnimationFrame;
  (testDom.window as unknown as { requestAnimationFrame: (cb: FrameRequestCallback) => number }).requestAnimationFrame = (cb) => {
    frames += 1;
    return originalRaf.call(testDom.window, cb);
  };
  try {
    await act(async () =>
      root.render(
        <AgentOfficeScene
          seated={[
            occupant({ key: "subagent:a", name: "Gated writer", zone: "waiting", statusText: "Waiting to use Write", station: "bench", emote: "!" }),
            occupant({ key: "subagent:b", name: "Runner", statusText: "Bash npm test", station: "terminal" }),
          ]}
          motion={false}
          zoom={1}
          night
          onSelect={(o) => selected.push(o.key)}
        />,
      ),
    );
    const canvas = container.querySelector("canvas");
    assert.equal(canvas?.getAttribute("aria-hidden"), "true", "the canvas is decoration");
    const buttons = [...container.querySelectorAll<HTMLButtonElement>('[data-testid="agent-office-occupant"]')];
    assert.equal(buttons.length, 2);
    assert.deepEqual(
      buttons.map((button) => [button.getAttribute("data-station"), button.getAttribute("aria-label")]),
      [
        ["bench", "Gated writer, Subagent, Waiting to use Write"],
        ["terminal", "Runner, Subagent, Bash npm test"],
      ],
    );
    assert.equal(container.querySelector('[data-testid="agent-office-scene"]')?.getAttribute("data-night"), "true");
    await act(async () => buttons[1]!.click());
    assert.deepEqual(selected, ["subagent:b"], "click-through uses the real occupant");
    assert.equal(frames, 0, "no animation frame is requested with motion off");
  } finally {
    testDom.window.requestAnimationFrame = originalRaf;
    await act(async () => root.unmount());
  }
});
