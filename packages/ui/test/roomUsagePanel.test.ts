// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/roomUsagePanel.test.ts
// specs/bot-rooms.md, "Usage": the rail panel shows what the report has and "not available" for the rest.
import assert from "node:assert/strict";
import test from "node:test";
import { createElement, act } from "react";
import { JSDOM } from "jsdom";
import type { TeamRoomUsage, TeamRoomView } from "../../services/src/team/teamRooms.ts";

test("usage panel renders known figures and 'not available' for missing ones", async () => {
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "http://localhost" });
  const globals = globalThis as unknown as Record<string, unknown>;
  const names = ["window", "document", "navigator", "HTMLElement", "Node", "Element", "MutationObserver", "IS_REACT_ACT_ENVIRONMENT"];
  const prior = new Map(names.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  for (const name of names) {
    Object.defineProperty(globalThis, name, {
      configurable: true,
      writable: true,
      value: name === "IS_REACT_ACT_ENVIRONMENT" ? true : (dom.window as unknown as Record<string, unknown>)[name],
    });
  }
  const { createRoot } = await import("react-dom/client");
  const { RoomUsagePanel } = await import("../src/work-chat/RoomUsagePanel.js");
  const root = createRoot(dom.window.document.getElementById("root")!);
  try {
    const usage: TeamRoomUsage = {
      roomId: "r1",
      members: [
        { profileId: "custom:coder", name: "coder", turns: 2, lastActiveAt: 1000, model: "qwen", provider: "local", workedMs: 65000, contextTokens: 1234, totalTokens: 2345, inputTokens: 2000, outputTokens: 345 },
        { profileId: "reviewer", name: "reviewer", turns: 0 },
      ],
      total: { turns: 2, workedMs: 65000, totalTokens: 2345 },
    };
    const room = { id: "r1", messages: [] } as unknown as TeamRoomView;
    await act(async () => {
      root.render(createElement(RoomUsagePanel, { room, load: async () => usage }));
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    const doc = dom.window.document;
    const rows = [...doc.querySelectorAll("[data-testid='room-usage-member']")];
    assert.equal(rows.length, 2);
    assert.match(doc.querySelector("[data-testid='room-usage-total']")!.textContent!, /2 turns.*1m 5s.*2,345 tokens/);
    assert.match(rows[0]!.textContent!, /local \/ qwen/);
    assert.match(rows[0]!.textContent!, /Tokens2,345 \(2,000 in, 345 out\)/);
    assert.match(rows[0]!.textContent!, /1,234 tokens/);
    assert.match(rows[0]!.textContent!, /Costnot available/);
    assert.match(rows[1]!.textContent!, /Modelnot available/);
    assert.match(rows[1]!.textContent!, /Turns0/);
  } finally {
    await act(async () => root.unmount());
    for (const [name, descriptor] of prior) {
      if (descriptor) Object.defineProperty(globals, name, descriptor);
      else delete globals[name];
    }
  }
});
