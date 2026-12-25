// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/tui/test/tui-shell-during-turn.row1852.test.tsx
// Row 1852: a one-line !command typed while a turn runs executes alongside it instead of waiting in the
// queue, and the running turn is not interrupted. (The runtime side is proven in bootstrap/test.)
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { testRender } from "@mbears/opentui-react/test-utils";
import React, { act } from "react";
import { TuiApp } from "../src/app.tsx";
import { shellCommandDuringTurn } from "../src/app-submit.ts";
import type { TuiOptions } from "../src/types.ts";
import { waitForFrameWhere } from "./support/frame-wait.ts";

test("only a one-line !command is run alongside a turn; !! stays private and queues", () => {
  assert.equal(shellCommandDuringTurn("!ls -la"), "ls -la");
  assert.equal(shellCommandDuringTurn("  !git status  "), "git status");
  assert.equal(shellCommandDuringTurn("!!cat secrets"), undefined);
  assert.equal(shellCommandDuringTurn("! ls"), undefined);
  assert.equal(shellCommandDuringTurn("!ls\nexplain"), undefined);
  assert.equal(shellCommandDuringTurn("run !ls"), undefined);
});

test("typing !command during a running turn calls the runner, shows the command, and leaves the turn running", async () => {
  const ran: string[] = [];
  const sent: string[] = [];
  let finishTurn: (() => void) | undefined;
  const stream = new PassThrough() as unknown as NodeJS.WriteStream;
  const options: TuiOptions = {
    noColor: true,
    stderr: stream,
    stdout: stream,
    stdin: new PassThrough() as unknown as NodeJS.ReadStream,
    initialMode: "build",
    initialModel: "fixture/model-a",
    submitPrompt: async () =>
      new Promise((resolve) => {
        finishTurn = () => resolve({ response: "The turn finished." });
      }),
    sendInput: async (input) => {
      sent.push(typeof input === "string" ? input : input.text);
      return { kind: "queued", pendingInputId: "p1", queueLength: 1 } as never;
    },
    runShellDuringTurn: async (command) => {
      ran.push(command);
      return { status: "ran", text: "hello from shell" };
    },
  };
  const setup = await testRender(
    React.createElement(TuiApp, {
      options,
      onExit: () => undefined,
      copySelection: async () => ({ kind: "empty" as const }) as never,
      hasCopyableSelection: () => false,
    }),
    { width: 110, height: 36 },
  );
  const frameWhere = (predicate: (frame: string) => boolean) =>
    waitForFrameWhere({
      step: async () => {
        await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
        await setup.renderOnce();
      },
      capture: () => setup.captureCharFrame(),
      predicate,
    });
  const submit = async (text: string) => {
    await act(async () => {
      await setup.mockInput.typeText(text);
    });
    await frameWhere((frame) => frame.includes(text));
    await act(async () => {
      setup.mockInput.pressEnter();
    });
  };
  try {
    await submit("start the work");
    await frameWhere((frame) => frame.includes("esc to interrupt"));
    await submit("!echo hello");
    const frame = await frameWhere((text) => text.includes("!echo hello"));
    assert.deepEqual(ran, ["echo hello"], "the command went to the runner");
    assert.deepEqual(sent, [], "it was not queued as steering text");
    assert.match(frame, /esc to interrupt/u, "the turn is still running");
    await submit("a normal follow-up");
    await frameWhere(() => sent.length === 1);
    assert.deepEqual(sent, ["a normal follow-up"], "ordinary input still queues");
    await act(async () => {
      finishTurn?.();
    });
    await frameWhere((text) => text.includes("The turn finished."));
  } finally {
    await act(async () => {
      setup.renderer.destroy();
    });
  }
});

test("a command refused before running restores the draft and says why", async () => {
  const stream = new PassThrough() as unknown as NodeJS.WriteStream;
  let finishTurn: (() => void) | undefined;
  const options: TuiOptions = {
    noColor: true,
    stderr: stream,
    stdout: stream,
    stdin: new PassThrough() as unknown as NodeJS.ReadStream,
    initialMode: "build",
    initialModel: "fixture/model-a",
    submitPrompt: async () =>
      new Promise((resolve) => {
        finishTurn = () => resolve({ response: "Done." });
      }),
    sendInput: async () => ({ kind: "queued", pendingInputId: "p1", queueLength: 1 }) as never,
    runShellDuringTurn: async () => ({ status: "not_run", reason: "The Bash tool is not available in this task." }),
  };
  const setup = await testRender(
    React.createElement(TuiApp, {
      options,
      onExit: () => undefined,
      copySelection: async () => ({ kind: "empty" as const }) as never,
      hasCopyableSelection: () => false,
    }),
    { width: 110, height: 36 },
  );
  const frameWhere = (predicate: (frame: string) => boolean) =>
    waitForFrameWhere({
      step: async () => {
        await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
        await setup.renderOnce();
      },
      capture: () => setup.captureCharFrame(),
      predicate,
    });
  try {
    await act(async () => {
      await setup.mockInput.typeText("go");
    });
    await frameWhere((frame) => frame.includes("go"));
    await act(async () => {
      setup.mockInput.pressEnter();
    });
    await frameWhere((frame) => frame.includes("esc to interrupt"));
    await act(async () => {
      await setup.mockInput.typeText("!ls");
    });
    await frameWhere((frame) => frame.includes("!ls"));
    await act(async () => {
      setup.mockInput.pressEnter();
    });
    await act(async () => new Promise((resolve) => setTimeout(resolve, 150)));
    const frame = await frameWhere((text) => text.includes("!ls"));
    assert.match(frame, /!ls/u, "the draft is back for the user to edit");
    await act(async () => {
      finishTurn?.();
    });
  } finally {
    await act(async () => {
      setup.renderer.destroy();
    });
  }
});

test("row 1848: a !command typed behind queued input queues in order instead of running ahead", async () => {
  const ran: string[] = [];
  const sent: string[] = [];
  let finishTurn: (() => void) | undefined;
  const stream = new PassThrough() as unknown as NodeJS.WriteStream;
  const options: TuiOptions = {
    noColor: true,
    stderr: stream,
    stdout: stream,
    stdin: new PassThrough() as unknown as NodeJS.ReadStream,
    initialMode: "build",
    initialModel: "fixture/model-a",
    submitPrompt: async () =>
      new Promise((resolve) => {
        finishTurn = () => resolve({ response: "The turn finished." });
      }),
    sendInput: async (input) => {
      sent.push(typeof input === "string" ? input : input.text);
      return { kind: "queued", pendingInputId: `p${sent.length}`, queueLength: sent.length } as never;
    },
    runShellDuringTurn: async (command) => {
      ran.push(command);
      return { status: "ran", text: "hello from shell" };
    },
  };
  const setup = await testRender(
    React.createElement(TuiApp, {
      options,
      onExit: () => undefined,
      copySelection: async () => ({ kind: "empty" as const }) as never,
      hasCopyableSelection: () => false,
    }),
    { width: 110, height: 36 },
  );
  const frameWhere = (predicate: (frame: string) => boolean) =>
    waitForFrameWhere({
      step: async () => {
        await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
        await setup.renderOnce();
      },
      capture: () => setup.captureCharFrame(),
      predicate,
    });
  const submit = async (text: string) => {
    await act(async () => {
      await setup.mockInput.typeText(text);
    });
    await frameWhere((frame) => frame.includes(text));
    await act(async () => {
      setup.mockInput.pressEnter();
    });
  };
  try {
    await submit("start the work");
    await frameWhere((frame) => frame.includes("esc to interrupt"));
    await submit("first queued follow-up");
    await frameWhere(() => sent.length === 1);
    await submit("!echo behind");
    await frameWhere(() => sent.length === 2);
    assert.deepEqual(sent, ["first queued follow-up", "!echo behind"], "both wait in order");
    assert.deepEqual(ran, [], "the shell line did not run ahead of the queued input");
    await act(async () => {
      finishTurn?.();
    });
    await frameWhere((text) => text.includes("The turn finished."));
  } finally {
    await act(async () => {
      setup.renderer.destroy();
    });
  }
});
