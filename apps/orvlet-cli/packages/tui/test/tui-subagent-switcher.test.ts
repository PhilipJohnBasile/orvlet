// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/tui/test/tui-subagent-switcher.test.ts
// The TUI subagent switcher in the rendered app (OpenTUI's test renderer): the sidebar lists the
// session's running and finished subagents from the session's subagent directory; clicking one
// opens its transcript read-only in the main view, a live event from that subagent appears in it,
// and Back returns to the main conversation. The agent runtime behind readSubagents and
// readSubagentTranscript is the boundary; the directory and transcript are the shapes it returns.
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { testRender } from "@mbears/opentui-react/test-utils";
import React, { act } from "react";
import type { OrvletSessionSubagentsResult } from "@orvlet/shared";
import { TuiApp } from "../src/app.tsx";
import type { TuiOptions } from "../src/types.ts";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const settle = () => act(async () => sleep(120));

async function frameWhere(setup: Awaited<ReturnType<typeof testRender>>, predicate: (frame: string) => boolean): Promise<string> {
  let frame = "";
  for (let attempt = 0; attempt < 80; attempt += 1) {
    await settle();
    await setup.renderOnce();
    frame = setup.captureCharFrame();
    if (predicate(frame)) return frame;
  }
  throw new Error(`frame never matched:\n${frame}`);
}

const DIRECTORY: OrvletSessionSubagentsResult = {
  revision: 3,
  childSessionIds: ["sess_child_run", "sess_child_done"],
  running: [
    { childSessionId: "sess_child_run", agentId: "agent_run", subagentType: "general-purpose", title: "Scan the parser", status: "running", startedAt: 1_000 },
  ],
  ended: {
    total: 1,
    items: [
      { childSessionId: "sess_child_done", agentId: "agent_done", subagentType: "explore", title: "Map the tests", status: "success", startedAt: 500, endedAt: 900 },
    ],
  },
};

function transcript(childSessionId: string, text: string) {
  const now = 1_000;
  return {
    sessionId: childSessionId,
    sequenceNumber: 2,
    messages: [
      { id: `${childSessionId}-u`, role: "user", content: `Task for ${childSessionId}`, timestamp: now },
      { id: `${childSessionId}-a`, role: "assistant", content: text, timestamp: now },
    ],
    events: [],
    replayMessageIds: [],
  } as never;
}

test("the sidebar lists subagents and opens a subagent's transcript, then returns", async () => {
  const opened: string[] = [];
  let emit: ((event: never) => void) | undefined;
  const stream = new PassThrough() as unknown as NodeJS.WriteStream;
  const options: TuiOptions = {
    noColor: true,
    stderr: stream,
    stdin: new PassThrough() as unknown as NodeJS.ReadStream,
    stdout: stream,
    initialModel: "fixture/model-a",
    terminalEnv: {},
    getMainSessionId: () => "sess_main",
    readSubagents: async () => DIRECTORY,
    readSubagentTranscript: async (childSessionId: string) => {
      opened.push(childSessionId);
      return transcript(childSessionId, childSessionId === "sess_child_run" ? "Parser scan in progress." : "Tests mapped.");
    },
    subscribeSessionEvents: (sink) => {
      emit = sink as never;
      return () => {
        emit = undefined;
      };
    },
    submitPrompt: async () => ({ response: "Main answer." }),
  } as TuiOptions;
  const setup = await testRender(
    React.createElement(TuiApp, {
      options,
      onExit: () => undefined,
      copySelection: async () => ({ status: "empty" }) as never,
      hasCopyableSelection: () => false,
    }),
    { width: 170, height: 40 },
  );
  const locate = (frame: string, label: string) => {
    const lines = frame.split("\n");
    const y = lines.findIndex((line) => line.includes(label));
    assert.ok(y >= 0, `"${label}" is on screen:\n${frame}`);
    return { x: lines[y]!.indexOf(label) + 1, y };
  };
  const click = async (frame: string, label: string) => {
    const at = locate(frame, label);
    await act(async () => setup.mockMouse.click(at.x, at.y));
  };
  try {
    // The directory: one running subagent, and a collapsed "Ended" group with one more.
    const listed = await frameWhere(setup, (text) => text.includes("Scan the parser"));
    assert.match(listed, /Subagents \(1\)/u);
    assert.match(listed, /general-purpose · running/u);
    assert.match(listed, /Ended \(1\)/u);
    assert.doesNotMatch(listed, /Map the tests/u);

    // Open the running subagent: its transcript replaces the main view.
    await click(listed, "Scan the parser");
    const running = await frameWhere(setup, (text) => text.includes("Parser scan in progress."));
    assert.match(running, /Task for sess_child_run/u);
    assert.deepEqual(opened, ["sess_child_run"]);

    // A live event from the open subagent is added to its transcript.
    await act(async () => {
      emit?.({
        type: "model_streaming",
        id: "evt-live",
        sessionId: "sess_child_run",
        sequenceNumber: 3,
        timestamp: 2_000,
        payload: { kind: "text_delta", delta: "Found two issues." },
      } as never);
    });
    await frameWhere(setup, (text) => text.includes("Found two issues.") && text.includes("Parser scan in progress."));

    // Expand "Ended" and switch to the finished subagent.
    await click(running, "Ended (1)");
    const expanded = await frameWhere(setup, (text) => text.includes("Map the tests"));
    await click(expanded, "Map the tests");
    const done = await frameWhere(setup, (text) => text.includes("Tests mapped."));
    assert.doesNotMatch(done, /Parser scan in progress\./u);
    assert.deepEqual(opened, ["sess_child_run", "sess_child_done"]);

    // Back (Escape) returns to the main conversation.
    await act(async () => setup.mockInput.pressEscape());
    const main = await frameWhere(setup, (text) => !text.includes("Tests mapped.") && text.includes("Type a prompt"));
    assert.match(main, /Subagents \(1\)/u);
  } finally {
    setup.renderer.destroy();
  }
});
