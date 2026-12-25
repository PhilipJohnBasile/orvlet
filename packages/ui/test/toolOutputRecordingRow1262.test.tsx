// Mounted UI coverage of the headless display path; real native export remains a separate gate.
import "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire, registerHooks } from "node:module";
const { Terminal } = createRequire(import.meta.url)(
  "@xterm/xterm",
) as typeof import("@xterm/xterm");
import { recordingPreamble } from "@orvlet/shared/terminal-recording";
import type { ConversationRow } from "@orvlet/shared/orvlet-protocol-v4";
import { buildConversationTurnRenderUnits } from "../src/v4/conversationTurnRenderUnits.js";
import { DEFAULT_CODE_PREVIEW_SETTINGS } from "../src/lib/codePreviewSettings.js";
import { buildLongTranscriptRows } from "./fixtures/longTranscriptRows.js";
import { ConversationToolOutputRecording } from "../src/v4/ConversationToolOutputRecording.js";
import type { IPlatformService } from "@orvlet/shared";
import type { IServiceAccessor } from "@orvlet/services";
import { TabStoreProvider } from "../src/store/TabStoreProvider.js";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { TooltipProvider } from "../src/components/ui/tooltip.js";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { ToolCallBlock } from "../src/ToolCallBlocks.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import type { TaskChatToolCallTreeNode } from "../src/lib/toolCallTree.js";
import { testDom } from "./domGlobals.js";
import { terminalRecorder } from "../src/terminal/terminalRecorder.js";
import { terminalInstanceRegistry } from "../src/terminal/terminalInstanceRegistry.js";
import { toolRecordingScope } from "../src/terminal/toolRecordingScope.js";

test("a running headless Bash card offers explicit recording without opening an interactive PTY", async () => {
  await mounted(async ({ render }) => {
    await render("first");
    const button = testDom.window.document.querySelector<HTMLButtonElement>(
      '[data-testid="tool-output-record"]',
    );
    assert.ok(button, "the normal Bash card needs a headless recording action");
    assert.equal(button.textContent, "Record output");
  });
});

const syntheticSecret = "sk-proj-Q7rT2mX9vLp4Kd8Wz3Hn6Yb1";

function bashNode(
  output: string,
  running = true,
  command = "printf synthetic",
  toolId = "row1262-live",
) {
  return {
    toolCall: {
      toolId,
      toolName: "Bash",
      kind: "execute",
      input: { command },
      status: running ? "in_progress" : "completed",
      ...(running
        ? {
            raw: {
              outputPreview: {
                text: output,
                fullText: output,
                totalLines: output.split("\n").length,
                totalBytes: new TextEncoder().encode(output).length,
                linesEstimated: false,
              },
            },
          }
        : { output }),
    },
    childToolCalls: [],
  } as unknown as TaskChatToolCallTreeNode;
}

async function mounted(
  run: (fixture: {
    render(
      output: string,
      options?: {
        running?: boolean;
        scope?: string;
        command?: string;
        toolId?: string;
        cardKey?: string;
        hidden?: boolean;
        windowMissing?: boolean;
      },
    ): Promise<void>;
    record(): Promise<void>;
    stop(): Promise<void>;
  }) => Promise<void>,
  saveFile?: IPlatformService["saveFile"],
) {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const button = () =>
    container.querySelector<HTMLButtonElement>('[data-testid="tool-output-record"]');
  try {
    await run({
      async render(output, options = {}) {
        const props = {
          toolCallNode: bashNode(output, options.running ?? true, options.command, options.toolId),
          workspacePath: "/same/path",
          recordingScope: options.scope ?? "scope-A",
        };
        const node = props.toolCallNode.toolCall;
        const row = {
          kind: "toolCall",
          rowId: 1,
          turnId: "turn",
          toolCallId: node.toolId,
          toolName: "Bash",
          status: options.running === false ? "success" : "running",
          inputText: "",
          input: node.input,
          outputPreview: (node.raw as { outputPreview?: unknown })?.outputPreview,
          ...(options.running === false ? { output: { text: output } } : {}),
        } as ConversationRow;
        await act(async () =>
          root.render(
            <OrvletIntlProvider><TabStoreProvider>
              <PlatformProvider platform={{ saveFile } as IPlatformService}>
                <ConversationToolOutputRecording
                  key={props.recordingScope}
                  scope={props.recordingScope}
                  rows={options.windowMissing ? [] : [row]}
                />
                {!options.hidden ? (
                  <ToolCallBlock key={options.cardKey ?? "card"} {...props} />
                ) : null}
              </PlatformProvider>
            </TabStoreProvider></OrvletIntlProvider>,
          ),
        );
      },
      async record() {
        assert.equal(button()?.textContent, "Record output");
        await act(async () => button()!.click());
      },
      async stop() {
        assert.equal(button()?.textContent, "Stop recording");
        await act(async () => button()!.click());
      },
    });
  } finally {
    await act(async () => root.unmount());
    container.replaceChildren();
    const toastClose = testDom.window.document.querySelector<HTMLButtonElement>(
      '#orvlet-toast-host button[aria-label="Close"]',
    );
    if (toastClose)
      await act(async () => {
        toastClose.click();
        await new Promise((resolve) => setTimeout(resolve, 250));
      });
    assert.equal(
      terminalRecorder.nextStopped("tool"),
      null,
      "scope unmount releases only this conversation's recording",
    );
  }
}

test("real headless zsh output is recorded through the mounted Bash card and exported as actual asciicast bytes", async () => {
  const directory = await mkdtemp(join(tmpdir(), "row1262-headless-cast-"));
  let savedPath = "";
  try {
    await mounted(
      async ({ render, record }) => {
        await render("");
        await record();
        assert.equal(
          terminalRecorder.nextStopped(),
          null,
          "no interactive recording was fabricated",
        );
        let output = "";
        let updates = Promise.resolve();
        const child = spawn(
          "/bin/zsh",
          [
            "-f",
            "-c",
            "printf 'first\\n'; sleep 0.12; printf 'second\\n'; sleep 0.12; printf 'third\\n'",
          ],
          { env: { PATH: "/usr/bin:/bin", HOME: directory }, stdio: ["ignore", "pipe", "pipe"] },
        );
        await new Promise<void>((resolve, reject) => {
          child.stdout.on("data", (chunk: Buffer) => {
            output += chunk.toString("utf8");
            const snapshot = output;
            updates = updates.then(() => render(snapshot));
          });
          child.once("error", reject);
          child.once("exit", (code) =>
            code === 0 ? resolve() : reject(new Error(`zsh exit ${code}`)),
          );
        });
        await updates;
        await render(output, { running: false });
        const stopped = terminalRecorder.nextStopped("tool");
        assert.ok(stopped);
        assert.equal(stopped.recording.events.length, 4);
        assert.match(
          stopped.recording.events.map((event) => event.data).join(""),
          /first\r\nsecond\r\nthird\r\n/u,
        );
        assert.ok(
          stopped.recording.events[3]!.t > stopped.recording.events[1]!.t,
          "actual observed time advances",
        );
        const dialog = testDom.window.document.querySelector(
          '[data-testid="terminal-recording-export"]',
        )!;
        const cast = Array.from(
          dialog.querySelectorAll<HTMLButtonElement>('button[role="radio"]'),
        ).find((el) => el.textContent?.includes("asciicast"))!;
        await act(async () => cast.click());
        const save = Array.from(dialog.querySelectorAll<HTMLButtonElement>("button")).find((el) =>
          el.textContent?.includes("Save"),
        )!;
        await act(async () => {
          save.click();
          await new Promise((resolve) => setTimeout(resolve, 30));
        });
        assert.ok(savedPath);
        const lines = (await readFile(savedPath, "utf8"))
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line));
        assert.equal(lines[0].version, 2);
        assert.equal(lines[0].width, 80);
        assert.equal(lines[0].height, 24);
        assert.equal(
          lines
            .slice(3)
            .map((event) => event[2])
            .join(""),
          "first\r\nsecond\r\nthird\r\n",
        );
        assert.equal(terminalRecorder.nextStopped("tool"), null);
      },
      async ({ data, suggestedName }) => {
        savedPath = join(directory, suggestedName);
        await writeFile(savedPath, new Uint8Array(data));
        return { success: true, path: savedPath };
      },
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("headless capture stays masked, survives unrelated PTY registry changes and redraws a replaced bounded preview", async () => {
  await mounted(async ({ render, record, stop }) => {
    await render(`TOKEN=${syntheticSecret}\nfirst`, {
      command: `printf API_KEY=${syntheticSecret}`,
    });
    await record();
    await act(async () => terminalInstanceRegistry.touch());
    assert.equal(
      terminalRecorder.nextStopped("tool"),
      null,
      "an unrelated terminal cannot stop this source",
    );
    await render(`TOKEN=${syntheticSecret}\nfirst\nsecond`);
    await render("replacement tail");
    await stop();
    const stopped = terminalRecorder.nextStopped("tool")!;
    assert.ok(stopped);
    const text = JSON.stringify(stopped.recording);
    assert.ok(!text.includes(syntheticSecret));
    assert.ok(text.includes("••••••••"));
    assert.equal(stopped.recording.events[1]!.data, "\r\nsecond");
    assert.ok(stopped.recording.events[2]!.data.startsWith("\u001b[0m\u001b[2J\u001b[H"));
    assert.match(stopped.recording.events[2]!.data, /replacement tail$/u);
    assert.equal(
      terminalRecorder.nextStopped(),
      null,
      "interactive export presentation cannot duplicate a tool sheet",
    );
    assert.equal(
      testDom.window.document.querySelectorAll('[data-testid="terminal-recording-export"]').length,
      1,
    );
  });
});

test("a source binding change cancels old save feedback and allows an independent recording with the same tool ID", async () => {
  let resolveSave!: (result: { success: boolean; path: string }) => void;
  const pending = new Promise<{ success: boolean; path: string }>((resolve) => {
    resolveSave = resolve;
  });
  await mounted(
    async ({ render, record, stop }) => {
      await render("old output");
      await record();
      await stop();
      const oldId = terminalRecorder.nextStopped("tool")!.sessionId;
      const dialog = testDom.window.document.querySelector(
        '[data-testid="terminal-recording-export"]',
      )!;
      await act(async () =>
        Array.from(dialog.querySelectorAll<HTMLButtonElement>('button[role="radio"]'))
          .find((el) => el.textContent?.includes("asciicast"))!
          .click(),
      );
      await act(async () =>
        Array.from(dialog.querySelectorAll<HTMLButtonElement>("button"))
          .find((el) => el.textContent?.includes("Save"))!
          .click(),
      );
      await render("new output", { scope: "scope-B" });
      assert.equal(terminalRecorder.nextStopped("tool", oldId), null);
      await record();
      await stop();
      const nextId = terminalRecorder.nextStopped("tool")!.sessionId;
      assert.notEqual(nextId, oldId);
      await act(async () => {
        resolveSave({ success: true, path: "/old-owner.cast" });
        await pending;
      });
      assert.equal(terminalRecorder.nextStopped("tool")!.sessionId, nextId);
      assert.doesNotMatch(
        testDom.window.document.querySelector("#orvlet-toast-host")?.textContent ?? "",
        /old-owner/u,
      );
    },
    () => pending,
  );
});

test("completed history offers no retrospective recording and exact owner scope distinguishes remote sessions and epochs", async () => {
  await mounted(async ({ render }) => {
    await render("historical output", { running: false });
    assert.equal(testDom.window.document.querySelector('[data-testid="tool-output-record"]'), null);
  });
  const base = { workspacePath: "/same/path", sessionId: "task", logEpoch: "one" };
  const local = toolRecordingScope(base);
  const remoteA = toolRecordingScope({
    ...base,
    workspaceIdentity: "  remote:A  ",
    workspaceRemoteSessionId: "remote-session-A",
  });
  const remoteB = toolRecordingScope({
    ...base,
    workspaceIdentity: "remote:B",
    workspaceRemoteSessionId: "remote-session-B",
  });
  assert.notEqual(local, remoteA);
  assert.notEqual(remoteA, remoteB);
  assert.notEqual(
    remoteA,
    toolRecordingScope({
      ...base,
      workspaceIdentity: "remote:A",
      workspaceRemoteSessionId: "remote-session-A",
      logEpoch: "two",
    }),
  );
  assert.equal(
    remoteA,
    toolRecordingScope({
      ...base,
      workspaceIdentity: "remote:A",
      workspaceRemoteSessionId: "remote-session-A",
    }),
  );
  assert.equal(toolRecordingScope({ workspacePath: "/same/path", sessionId: "task" }), undefined);
});

async function replayLines(
  recording: NonNullable<ReturnType<typeof terminalRecorder.nextStopped>>["recording"],
) {
  const term = new Terminal({ cols: recording.cols, rows: recording.rows, allowProposedApi: true });
  try {
    const write = (data: string) => new Promise<void>((resolve) => term.write(data, resolve));
    await write(recordingPreamble(recording));
    for (const event of recording.events) await write(event.data);
    return Array.from(
      { length: 5 },
      (_, index) => term.buffer.active.getLine(index)?.translateToString(true) ?? "",
    );
  } finally {
    term.dispose();
  }
}

test("real xterm replay preserves empty and newline-terminated initial tool cursor", async () => {
  for (const initial of ["", "first\n"]) {
    await mounted(async ({ render, record, stop }) => {
      await render(initial);
      await record();
      await render(initial === "" ? "first\nsecond\n" : `${initial}second\n`);
      await stop();
      assert.deepEqual(
        (await replayLines(terminalRecorder.nextStopped("tool")!.recording)).slice(0, 4),
        ["$ printf synthetic", "first", "second", ""],
      );
    });
  }
});

test("same-source card regroup/remount and collapsed history preserve active capture and completed export", async () => {
  await mounted(async ({ render, record }) => {
    await render("first");
    await record();
    const id = terminalRecorder.toolOutputId("scope-A", "row1262-live")!;
    await render("first\nsecond", { cardKey: "execute-group-child" });
    assert.equal(terminalRecorder.toolOutputId("scope-A", "row1262-live"), id);
    assert.equal(
      testDom.window.document.querySelector('[data-testid="tool-output-record"]')?.textContent,
      "Stop recording",
    );
    await render("first\nsecond\nthird", { hidden: true });
    assert.notEqual(
      terminalRecorder.startedAt(id),
      null,
      "presentation filtering does not stop capture",
    );
    await render("first\nsecond\nthird", { running: false, hidden: true });
    assert.equal(terminalRecorder.startedAt(id), null);
    assert.equal(terminalRecorder.nextStopped("tool")!.sessionId, id);
    assert.ok(testDom.window.document.querySelector('[data-testid="terminal-recording-export"]'));
    assert.deepEqual(
      (await replayLines(terminalRecorder.nextStopped("tool")!.recording)).slice(0, 4),
      ["$ printf synthetic", "first", "second", "third"],
    );
  });
});

test("a recovered row window can stop an unavailable source without erasing its export", async () => {
  await mounted(async ({ render, record }) => {
    await render("captured");
    await record();
    const id = terminalRecorder.toolOutputId("scope-A", "row1262-live")!;
    await render("", { hidden: true, windowMissing: true });
    assert.equal(terminalRecorder.startedAt(id), null);
    assert.equal(terminalRecorder.nextStopped("tool")!.sessionId, id);
    assert.ok(testDom.window.document.querySelector('[data-testid="terminal-recording-export"]'));
  });
});

test("multi-line command replay and preview replacement preserve command cursor columns", async () => {
  await mounted(async ({ render, record, stop }) => {
    await render("first\n", { command: "printf first\nprintf second" });
    await record();
    await render("replacement\n", { command: "printf first\nprintf second" });
    await stop();
    assert.deepEqual(
      (await replayLines(terminalRecorder.nextStopped("tool")!.recording)).slice(0, 4),
      ["$ printf first", "printf second", "replacement", ""],
    );
  });
});

test("duplicate scope hosts mount one export sheet and closing one preserves capture and transfers presentation", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const scope = "scope-duplicate";
  const row = {
    kind: "toolCall",
    rowId: 1,
    turnId: "turn",
    toolCallId: "same",
    toolName: "Bash",
    status: "running",
    inputText: "",
    input: { command: "printf first" },
    outputPreview: {
      text: "first",
      fullText: "first",
      totalLines: 1,
      totalBytes: 5,
      linesEstimated: false,
    },
  } as ConversationRow;
  const render = async (first: boolean, rows: ConversationRow[]) =>
    act(async () =>
      root.render(
        <PlatformProvider
          platform={{ saveFile: async () => ({ success: false }) } as unknown as IPlatformService}
        >
          {first ? <ConversationToolOutputRecording key="first" scope={scope} rows={rows} /> : null}
          <ConversationToolOutputRecording key="second" scope={scope} rows={rows} />
        </PlatformProvider>,
      ),
    );
  try {
    await render(true, [row]);
    let id = "";
    await act(async () => {
      id = terminalRecorder.startToolOutput({
        scope,
        toolId: "same",
        command: "printf first",
        output: "first",
      });
    });
    await render(false, [row]);
    assert.notEqual(
      terminalRecorder.startedAt(id),
      null,
      "closing one host cannot discard the remaining host's recording",
    );
    await act(async () => terminalRecorder.stop(id));
    assert.equal(
      testDom.window.document.querySelectorAll('[data-testid="terminal-recording-export"]').length,
      1,
    );
    await render(true, [row]);
    assert.equal(
      testDom.window.document.querySelectorAll('[data-testid="terminal-recording-export"]').length,
      1,
      "same scope never mounts two dialogs",
    );
    assert.equal(terminalRecorder.nextStoppedTool(scope)!.sessionId, id);
  } finally {
    await act(async () => root.unmount());
    container.replaceChildren();
    assert.equal(terminalRecorder.nextStoppedTool(scope), null);
  }
});

test("production turn grouping and final assistant history preserve capture and export", async () => {
  const assets = registerHooks({
    load(url, context, nextLoad) {
      if (/\.(png|jpe?g|gif|webp|svg|mp3|css)(\?.*)?$/u.test(url))
        return {
          format: "module",
          source: `export default ${JSON.stringify(url)};`,
          shortCircuit: true,
        };
      return nextLoad(url, context);
    },
  });
  const { ConversationTurnGroup } = await import("../src/v4/ConversationTurnGroup.js");
  assets.deregister();
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const context = {
    workspacePath: "/same/path",
    sessionId: "production-turn",
    logEpoch: "epoch",
    theme: "light" as const,
    codePreviewSettings: DEFAULT_CODE_PREVIEW_SETTINGS,
    toolGroupingTerminalEnabled: true,
  };
  const scope = toolRecordingScope(context)!;
  const base = buildLongTranscriptRows(0, 0).filter((row) => row.kind !== "reasoning");
  const tool = (id: number, text: string): ConversationRow => ({
    rowId: id,
    createdAt: Date.now(),
    createdAtSeq: id,
    turnId: "turn-0",
    kind: "toolCall",
    toolCallId: `production-${id}`,
    toolName: "Bash",
    status: "running",
    inputText: "",
    input: { command: `printf ${id}` },
    outputPreview: {
      text,
      fullText: text,
      totalLines: text.split("\n").length,
      totalBytes: text.length,
      linesEstimated: false,
    },
  });
  const render = async (rows: ConversationRow[], running = true) => {
    const unit = buildConversationTurnRenderUnits(rows, {
      nowMs: Date.now(),
      sessionPhase: running ? "running" : "completedSuccess",
    })[0]!;
    await act(async () =>
      root.render(
        <OrvletIntlProvider><TabStoreProvider>
          <PlatformProvider
            platform={{ saveFile: async () => ({ success: false }) } as unknown as IPlatformService}
          >
            <ConversationToolOutputRecording scope={scope} rows={rows} />
            <TooltipProvider>
              <ServiceProvider
                services={
                  { settingService: { get: async () => ({}) } } as unknown as IServiceAccessor
                }
              >
                <ConversationTurnGroup unit={unit} context={context} />
              </ServiceProvider>
            </TooltipProvider>
          </PlatformProvider>
        </TabStoreProvider></OrvletIntlProvider>,
      ),
    );
  };
  try {
    await render([...base, tool(3, "first")]);
    const record = container.querySelector<HTMLButtonElement>('[data-testid="tool-output-record"]');
    assert.ok(record, "actual production ungrouped Bash exposes recording");
    await act(async () => record.click());
    const id = terminalRecorder.toolOutputId(scope, "production-3")!;
    await render([...base, tool(3, "first\nsecond"), tool(4, "other")]);
    assert.notEqual(terminalRecorder.startedAt(id), null);
    assert.equal(terminalRecorder.toolOutputId(scope, "production-3"), id);
    const finished = [...base, tool(3, "first\nsecond\nthird"), tool(4, "other")].map((row) =>
      row.kind === "turnHeader"
        ? { ...row, state: "completedSuccess" }
        : row.kind === "toolCall"
          ? { ...row, status: "success", output: { text: row.outputPreview!.fullText } }
          : row,
    ) as ConversationRow[];
    finished.push({
      rowId: 5,
      createdAt: Date.now(),
      createdAtSeq: 5,
      turnId: "turn-0",
      kind: "assistantText",
      text: "Finished.",
      state: "complete",
    } as ConversationRow);
    await render(finished, false);
    assert.equal(terminalRecorder.nextStoppedTool(scope)!.sessionId, id);
    assert.equal(
      testDom.window.document.querySelectorAll('[data-testid="terminal-recording-export"]').length,
      1,
    );
    assert.deepEqual(
      (await replayLines(terminalRecorder.nextStoppedTool(scope)!.recording)).slice(0, 4),
      ["$ printf 3", "first", "second", "third"],
    );
  } finally {
    await act(async () => root.unmount());
    container.replaceChildren();
    assert.equal(terminalRecorder.nextStoppedTool(scope), null);
  }
});

for (const result of [
  { success: false, canceled: true },
  { success: false, error: "io_error" },
  { success: true, path: "/synthetic/transfer.cast" },
])
  test(`presenter transfer retains single save admission and applies ${result.success ? "success" : result.canceled ? "cancellation" : "failure"} to the same record`, async () => {
    const container = testDom.window.document.getElementById("root")!;
    const root = createRoot(container);
    const scope = "scope-pending-transfer";
    let resolveSave!: (result: {
      success: boolean;
      canceled?: boolean;
      path?: string;
      error?: string;
    }) => void;
    const pending = new Promise<{
      success: boolean;
      canceled?: boolean;
      path?: string;
      error?: string;
    }>((resolve) => {
      resolveSave = resolve;
    });
    let saves = 0;
    const platform = {
      saveFile: () => {
        saves++;
        return pending;
      },
    } as unknown as IPlatformService;
    const render = async (first: boolean) =>
      act(async () =>
        root.render(
          <PlatformProvider platform={platform}>
            {first ? <ConversationToolOutputRecording key="first" scope={scope} rows={[]} /> : null}
            <ConversationToolOutputRecording key="second" scope={scope} rows={[]} />
          </PlatformProvider>,
        ),
      );
    const dialog = () =>
      testDom.window.document.querySelector('[data-testid="terminal-recording-export"]')!;
    const save = () =>
      Array.from(dialog().querySelectorAll<HTMLButtonElement>("button")).find((el) =>
        el.textContent?.includes("Save"),
      )!;
    try {
      await render(true);
      await act(async () => {
        const id = terminalRecorder.startToolOutput({
          scope,
          toolId: "same",
          command: "printf first",
          output: "first",
        });
        terminalRecorder.stop(id);
      });
      await act(async () =>
        Array.from(dialog().querySelectorAll<HTMLButtonElement>('button[role="radio"]'))
          .find((el) => el.textContent?.includes("asciicast"))!
          .click(),
      );
      await act(async () => {
        save().click();
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
      assert.equal(saves, 1);
      await render(false);
      assert.equal(save().disabled, true);
      await act(async () => save().click());
      assert.equal(saves, 1, "presenter transfer cannot admit another concurrent save");
      await act(async () => {
        resolveSave(result);
        await pending;
      });
      if (result.success) {
        assert.equal(terminalRecorder.nextStoppedTool(scope), null);
        assert.equal(
          testDom.window.document.querySelector('[data-testid="terminal-recording-export"]'),
          null,
        );
        assert.match(
          testDom.window.document.querySelector("#orvlet-toast-host")?.textContent ?? "",
          /transfer\.cast/u,
        );
      } else {
        assert.equal(save().disabled, false);
        assert.ok(
          terminalRecorder.nextStoppedTool(scope),
          "cancellation/failure retains the captured record",
        );
        if (!result.canceled)
          assert.match(
            testDom.window.document.querySelector("#orvlet-toast-host")?.textContent ?? "",
            /could not be saved/u,
          );
      }
    } finally {
      await act(async () => root.unmount());
      container.replaceChildren();
      assert.equal(terminalRecorder.nextStoppedTool(scope), null);
      const toastClose = testDom.window.document.querySelector<HTMLButtonElement>(
        '#orvlet-toast-host button[aria-label="Close"]',
      );
      if (toastClose)
        await act(async () => {
          toastClose.click();
          await new Promise((resolve) => setTimeout(resolve, 250));
        });
    }
  });
