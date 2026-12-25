import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import test from "node:test";
import React, { act } from "react";
import { testRender } from "@mbears/opentui-react/test-utils";
import { TuiApp } from "../src/app.tsx";
import { localComposerCommand } from "../src/app-local-commands.ts";
import { createCommandCenter } from "../../cli/src/command-center/create.ts";
import type { TuiOptions, TuiSubmitPromptResult } from "../src/types.ts";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("local replacement keeps inline attachment tokens and rejects extra text", () => {
  const attachments = [
    { id: 1, type: "file" as const, path: "kept.txt", placeholder: "@kept.txt" },
  ];
  assert.equal(localComposerCommand("/mention @kept.txt", attachments)?.replacement, "@kept.txt @");
  assert.equal(localComposerCommand("/status @kept.txt", attachments)?.replacement, "@kept.txt");
  assert.equal(
    localComposerCommand("/diff staged @kept.txt", attachments)?.commandText,
    "/diff staged",
  );
  assert.match(
    localComposerCommand("/mention extra @kept.txt", attachments)?.error ?? "",
    /Usage/u,
  );
});

test("actual TUI admits local inspection and file picker during an active turn without queueing", async () => {
  let modelPrompts = 0,
    queued = 0,
    references = 0;
  let finish!: (result: TuiSubmitPromptResult) => void;
  const app = {
    readConfigProvenance: async () => ({
      version: 1,
      domain: "cli-runtime-config-startup",
      entries: [
        {
          key: "permission.mode",
          value: "build",
          state: "default",
          operation: "assigned",
          redacted: false,
          sources: [{ scope: "system", label: "System defaults" }],
        },
      ],
      diagnostics: [],
      files: [],
      truncated: false,
      totalEntries: 1,
    }),
    readContextReportInput: async () => ({ usedTokens: 0, windowTokens: 0 }),
    submitPrompt: async () => {
      modelPrompts++;
      return new Promise<TuiSubmitPromptResult>((resolve) => {
        finish = resolve;
      });
    },
  };
  const commandCenter = createCommandCenter({
    getApp: async () => app as never,
    resumeApp: async () => {
      throw Error("unused");
    },
    readWorkspaceDiff: async () => "REAL-LOCAL-DIFF-PORT\n+edited line",
  });
  const stream = new PassThrough();
  const options: TuiOptions = {
    noColor: true,
    stdout: stream as never,
    stderr: stream as never,
    stdin: new PassThrough() as never,
    terminalEnv: {},
    initialMode: "build",
    initialModel: "fixture/model",
    submitPrompt: commandCenter,
    sendInput: async () => {
      queued++;
      throw Error("Local command must not queue");
    },
    listWorkspacePathSuggestions: async () => {
      references++;
      return { items: [{ kind: "file", path: "kept.txt" }], truncated: false };
    },
  };
  const setup = await testRender(
    React.createElement(TuiApp, {
      options,
      onExit: () => {},
      copySelection: async () => ({ status: "empty" }) as never,
      hasCopyableSelection: () => false,
    }),
    { width: 110, height: 34 },
  );
  const submitText = async (text: string) => {
    await act(async () => setup.mockInput.typeText(text));
    await setup.waitForFrame((frame) => frame.includes(text));
    await act(async () => setup.mockInput.pressEnter());
  };
  // Polls the rendered frame (the public observable) until it matches, in real time.
  // setup.waitForFrame stops as soon as the renderer reports idle, which under load can
  // happen while the final commit is still on its way to the frame buffer; the turn's
  // finish response is appended after the long local-command sequence, so the last
  // assertion waits on the frame content itself instead of the renderer's idle signal.
  const waitForFrameText = async (
    predicate: (text: string) => boolean,
    description: string,
  ): Promise<string> => {
    const deadline = Date.now() + 15_000;
    let frame = setup.captureCharFrame();
    while (!predicate(frame)) {
      if (Date.now() >= deadline) {
        assert.fail(`Timed out waiting for ${description} in the frame:\n${frame}`);
      }
      await sleep(50);
      await setup.renderOnce();
      frame = setup.captureCharFrame();
    }
    return frame;
  };
  try {
    await setup.waitForFrame((text) => text.includes("Type a prompt"));
    await submitText("hold this turn");
    await setup.waitFor(() => modelPrompts === 1);
    await sleep(100);
    await setup.renderOnce();
    await sleep(100);
    await submitText("/status");
    await setup.waitForFrame((text) => text.includes("No model request has been made"));
    assert.equal(queued, 0);
    await sleep(100);
    await submitText("/debug-config permission");
    await setup.waitForFrame((text) => text.includes("permission.mode = build"));
    assert.equal(queued, 0);
    assert.equal(modelPrompts, 1);
    await sleep(100);
    await submitText("/diff");
    await setup.waitForFrame((text) => text.includes("REAL-LOCAL-DIFF-PORT"));
    await sleep(100);
    await submitText("/mention");
    await setup.waitForFrame((text) => text.includes("kept.txt"));
    assert.ok(references > 0);
    const firstPickerReads = references;
    await act(async () => setup.mockInput.pressEscape());
    await act(async () => sleep(180));
    await setup.waitForFrame((text) => !text.includes("kept.txt"));
    await act(async () => setup.mockInput.pressKey("u", { ctrl: true }));
    await act(async () => sleep(100));
    await setup.waitForFrame((text) => text.includes("Type to queue input"));
    await submitText("/mention");
    await setup.waitForFrame((text) => text.includes("kept.txt"));
    assert.ok(references > firstPickerReads, "a fresh /mention reopens a dismissed picker");
    await act(async () => setup.mockInput.pressEnter());
    await setup.waitForFrame((text) => text.includes("@kept.txt"));
    assert.equal(modelPrompts, 1);
    assert.equal(queued, 0);
    await act(async () => finish({ response: "Finished after inspection." }));
    await waitForFrameText(
      (text) => text.includes("Finished after inspection.") && text.includes("@kept.txt"),
      "the finished response and the kept attachment",
    );
  } finally {
    if (finish) finish({ response: "Done" });
    setup.renderer.destroy();
  }
});

test("pending local report cancellation preserves active turn and drops disposed replies", async () => {
  const { JSDOM } = await import("jsdom");
  const dom = new JSDOM("<!doctype html><div id='root'></div>");
  const names = ["window", "document", "navigator", "IS_REACT_ACT_ENVIRONMENT"];
  const prior = new Map(
    names.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]),
  );
  for (const name of names)
    Object.defineProperty(globalThis, name, {
      configurable: true,
      value:
        name === "IS_REACT_ACT_ENVIRONMENT" ? true : dom.window[name as keyof typeof dom.window],
    });
  const { createRoot } = await import("react-dom/client");
  const { useSubmitValue } = await import("../src/app-submit-controller.ts");
  const pending: Array<{ signal: AbortSignal; resolve: (result: TuiSubmitPromptResult) => void }> =
    [];
  const activeTurn = new AbortController();
  const attachments = [
    { id: 1, type: "file" as const, path: "kept.txt", placeholder: "@kept.txt" },
  ];
  let messages: Array<{ content: string }> = [];
  let draft = "",
    status = "";
  let submit!: ReturnType<typeof useSubmitValue>;
  function Probe() {
    submit = useSubmitValue({
      busy: true,
      draftAttachmentsRef: { current: attachments },
      emptyPromptStatus: "Empty",
      messageInsertIndex: 0,
      options: {
        submitPrompt: async (_text, { abortSignal }) =>
          new Promise((resolve) => pending.push({ signal: abortSignal, resolve })),
        listWorkspacePathSuggestions: async () => ({ items: [], truncated: false }),
      } as never,
      resolveSubmittedText: (text) => text,
      setDraftValue: (value) => {
        draft = value;
      },
      setMessages: (update) => {
        messages = typeof update === "function" ? update(messages as never) : update;
      },
      setStatus: (value) => {
        status = value;
      },
      setSlashSelection: () => {},
      turnRef: { current: activeTurn },
    } as Parameters<typeof useSubmitValue>[0]);
    return null;
  }
  const root = createRoot(document.getElementById("root")!);
  try {
    await act(async () => root.render(React.createElement(Probe)));
    draft = "/debug-config --bad @kept.txt";
    await act(async () => submit(draft));
    assert.equal(draft, "/debug-config --bad @kept.txt");
    assert.match(status, /Usage/u);
    assert.equal(pending.length, 0);
    for (const text of ["/model", "/new", "/clear"]) {
      draft = text;
      await act(async () => submit(text));
      assert.equal(draft, text, "busy model/new commands retain the draft");
      assert.match(status, /Wait for the current turn/u);
      assert.equal(pending.length, 0);
    }
    let first!: Promise<void>, second!: Promise<void>;
    await act(async () => {
      first = submit("/status @kept.txt");
    });
    assert.equal(draft, "@kept.txt");
    await act(async () => {
      second = submit("/diff @kept.txt");
    });
    assert.equal(pending[0]!.signal.aborted, true);
    await act(async () => {
      pending[0]!.resolve({ response: "STALE" });
      await first;
    });
    assert.deepEqual(messages, []);
    await act(async () => {
      pending[1]!.resolve({ response: "CURRENT" });
      await second;
    });
    assert.deepEqual(
      messages.map((message) => message.content),
      ["CURRENT"],
    );
    await act(async () => submit("/mention @kept.txt"));
    assert.equal(draft, "@kept.txt @");
    assert.equal(attachments.length, 1);
    await act(async () => {
      first = submit("/status");
    });
    await act(async () => root.unmount());
    assert.equal(pending[2]!.signal.aborted, true);
    pending[2]!.resolve({ response: "DISPOSED" });
    await first;
    assert.deepEqual(
      messages.map((message) => message.content),
      ["CURRENT"],
    );
    assert.equal(activeTurn.signal.aborted, false);
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    for (const [name, descriptor] of prior)
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
  }
});
