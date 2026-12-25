// Row 1262: exercise the stopped-recording dialog through the saveFile boundary.
// Run: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/terminalRecordingExportRow1262.test.tsx
import "./domGlobals.js";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { IPlatformService } from "@orvlet/shared";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { TerminalPanelDialogs } from "../src/terminal/TerminalPanelDialogs.js";
import { exportRecording } from "../src/terminal/terminalRecordingExport.js";
import { terminalRecorder } from "../src/terminal/terminalRecorder.js";
import type { TerminalInstanceEntry } from "../src/terminal/terminalInstanceRegistry.js";
import { testDom } from "./domGlobals.js";

function setupRoot(): { root: Root; container: HTMLElement } {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  return { root, container };
}

function stoppedRecording(sessionId: string): void {
  const entry = {
    sessionId,
    terminalId: `${sessionId}-terminal`,
    term: {
      cols: 40,
      rows: 8,
      buffer: {
        active: {
          baseY: 0,
          cursorY: 0,
          getLine: () => ({ translateToString: () => "$ echo recorded" }),
        },
      },
    },
    label: "recording fixture",
    shell: "/bin/zsh",
    dataTaps: new Set<(data: string) => void>(),
  } as unknown as TerminalInstanceEntry;
  terminalRecorder.start(entry);
  for (const tap of entry.dataTaps) tap("\r\nrecorded output\r\n");
  terminalRecorder.stop(sessionId, "user");
}

async function waitFor(predicate: () => boolean, label: string): Promise<void> {
  for (let attempt = 0; attempt < 30 && !predicate(); attempt += 1) {
    await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
  }
  assert.ok(predicate(), `timed out waiting for ${label}`);
}

function renderDialogs(root: Root, platform: Pick<IPlatformService, "saveFile">): void {
  root.render(
    <PlatformProvider platform={platform as IPlatformService}>
      <TerminalPanelDialogs
        dialog={null}
        onClose={() => {}}
        workspacePath={undefined}
        workspaceKey="/workspace/row-1262"
        activeSessionId={null}
      />
    </PlatformProvider>,
  );
}

async function exportAsciicast(): Promise<void> {
  const dialog = testDom.window.document.querySelector('[data-testid="terminal-recording-export"]');
  assert.ok(dialog, "the stopped recording opens the export dialog");
  const format = Array.from(
    dialog.querySelectorAll<HTMLButtonElement>('button[role="radio"]'),
  ).find((button) => button.textContent?.includes("asciicast"));
  assert.ok(format, "asciicast is available as a text-only export path");
  await act(async () => format.click());
}

async function dismissToast(): Promise<void> {
  const close = testDom.window.document.querySelector<HTMLButtonElement>(
    '#orvlet-toast-host button[aria-label="Close"]',
  );
  if (close) {
    await act(async () => {
      close.click();
      await new Promise((resolve) => setTimeout(resolve, 250));
    });
  }
}

test("stopped recording remains visible until saveFile finishes writing, then reports and dismisses", async () => {
  const sessionId = "row-1262-save-complete";
  stoppedRecording(sessionId);
  const pending = terminalRecorder.nextStopped();
  assert.equal(pending?.sessionId, sessionId);
  const directory = await mkdtemp(join(tmpdir(), "orvlet-row1262-recording-"));
  let signalSaveStarted!: () => void;
  let resolveSave!: () => void;
  const saveStarted = new Promise<void>((resolve) => (signalSaveStarted = resolve));
  const saveGate = new Promise<void>((resolve) => (resolveSave = resolve));
  let savedPath = "";
  const platform = {
    async saveFile(request: { data: ArrayBuffer; suggestedName: string }) {
      signalSaveStarted();
      await saveGate;
      savedPath = join(directory, request.suggestedName);
      await writeFile(savedPath, new Uint8Array(request.data));
      return { success: true, path: savedPath };
    },
  } as Pick<IPlatformService, "saveFile">;
  const { root, container } = setupRoot();

  try {
    await act(async () => renderDialogs(root, platform));
    await exportAsciicast();
    const dialog = testDom.window.document.querySelector(
      '[data-testid="terminal-recording-export"]',
    )!;
    const save = Array.from(dialog.querySelectorAll<HTMLButtonElement>("button")).find((button) =>
      button.textContent?.includes("Save"),
    );
    assert.ok(save);
    assert.match(save.textContent ?? "", /Save/u);

    await act(async () => {
      save.click();
      await saveStarted;
    });
    const status = testDom.window.document.querySelector(
      '[data-testid="terminal-recording-export"] [role="status"]',
    );
    assert.equal(
      status?.textContent,
      "Choose a save location…",
      "the dialog describes the native picker phase",
    );
    assert.equal(save.disabled, true, "another export cannot start while saveFile is unresolved");
    assert.equal(
      terminalRecorder.nextStopped()?.sessionId,
      sessionId,
      "the recording is retained until the file write succeeds",
    );

    await act(async () => {
      resolveSave();
      await saveGate;
    });
    await waitFor(
      () =>
        (testDom.window.document.querySelector("#orvlet-toast-host")?.textContent ?? "").includes(
          "Saved to",
        ),
      "the completed save notification",
    );

    const bytes = await readFile(savedPath, "utf8");
    assert.match(savedPath, /terminal-recording-\d{4}-\d{2}-\d{2}-\d{4}\.cast$/u);
    assert.match(bytes, /"width":40,"height":8/u);
    assert.match(bytes, /recorded output/u);
    assert.equal(
      terminalRecorder.nextStopped(),
      null,
      "a successfully saved recording leaves the pending queue",
    );
    assert.equal(
      testDom.window.document.querySelector('[data-testid="terminal-recording-export"]'),
      null,
    );
    assert.match(
      testDom.window.document.querySelector("#orvlet-toast-host")?.textContent ?? "",
      /Saved to/u,
    );
  } finally {
    resolveSave();
    await act(async () => root.unmount());
    container.replaceChildren();
    if (terminalRecorder.nextStopped()?.sessionId === sessionId) {
      terminalRecorder.dismissStopped(terminalRecorder.nextStopped()!);
    }
    await dismissToast();
    await rm(directory, { recursive: true, force: true });
  }
});

test("saveFile cancellation and write failure keep the stopped recording available", async () => {
  for (const [sessionId, outcome] of [
    ["row-1262-save-canceled", { success: false, canceled: true }],
    ["row-1262-save-failed", { success: false, error: "write_failed" }],
  ] as const) {
    stoppedRecording(sessionId);
    const { root, container } = setupRoot();
    const platform = {
      async saveFile() {
        return outcome;
      },
    } as Pick<IPlatformService, "saveFile">;
    try {
      await act(async () => renderDialogs(root, platform));
      await exportAsciicast();
      const dialog = testDom.window.document.querySelector(
        '[data-testid="terminal-recording-export"]',
      )!;
      const save = Array.from(dialog.querySelectorAll<HTMLButtonElement>("button")).find((button) =>
        button.textContent?.includes("Save"),
      );
      assert.ok(save);
      await act(async () => {
        save.click();
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      assert.ok(testDom.window.document.querySelector('[data-testid="terminal-recording-export"]'));
      assert.equal(
        testDom.window.document.querySelector(
          '[data-testid="terminal-recording-export"] [role="status"]',
        ),
        null,
        "cancel and failure clear the native-picker wait status",
      );
      assert.equal(terminalRecorder.nextStopped()?.sessionId, sessionId);
      if (outcome.error) {
        await waitFor(
          () =>
            (
              testDom.window.document.querySelector("#orvlet-toast-host")?.textContent ?? ""
            ).includes("could not be saved"),
          "a readable write-failure notification",
        );
        const message =
          testDom.window.document.querySelector("#orvlet-toast-host")?.textContent ?? "";
        assert.match(message, /could not be saved/i);
        assert.doesNotMatch(
          message,
          /write_failed/u,
          "internal save error codes stay out of user-facing copy",
        );
      }
    } finally {
      await act(async () => root.unmount());
      container.replaceChildren();
      if (terminalRecorder.nextStopped()?.sessionId === sessionId) {
        terminalRecorder.dismissStopped(terminalRecorder.nextStopped()!);
      }
      await dismissToast();
    }
  }
});

// A controlled canvas only exercises asynchronous cancellation and error admission. It is not
// Chromium/WebP image acceptance; the Electron fixture owns that evidence.
function controlledCanvas(outcome: "success" | "failure") {
  const keys = ["OffscreenCanvas", "ImageData"] as const;
  const descriptors = keys.map((key) => Object.getOwnPropertyDescriptor(globalThis, key));
  let began!: () => void;
  let release!: () => void;
  const started = new Promise<void>((resolve) => (began = resolve));
  const gate = new Promise<void>((resolve) => (release = resolve));
  const still = new Uint8Array([
    82, 73, 70, 70, 18, 0, 0, 0, 87, 69, 66, 80, 86, 80, 56, 76, 5, 0, 0, 0, 47, 1, 64, 0, 0, 0,
  ]);
  class Canvas {
    constructor(
      readonly width: number,
      readonly height: number,
    ) {}
    getContext() {
      return {
        font: "",
        fillStyle: "",
        textBaseline: "",
        measureText: () => ({ width: 1 }),
        fillRect() {},
        fillText() {},
        putImageData() {},
        getImageData: () => ({
          width: this.width,
          height: this.height,
          data: new Uint8ClampedArray(this.width * this.height * 4),
        }),
      };
    }
    async convertToBlob() {
      began();
      await gate;
      if (outcome === "failure") throw new Error("WebP encoding failed.");
      return new Blob([still], { type: "image/webp" });
    }
  }
  Object.defineProperty(globalThis, "OffscreenCanvas", { configurable: true, value: Canvas });
  Object.defineProperty(globalThis, "ImageData", {
    configurable: true,
    value: class {
      constructor(
        readonly data: Uint8ClampedArray,
        readonly width: number,
        readonly height: number,
      ) {}
    },
  });
  return {
    started,
    release,
    restore() {
      keys.forEach((key, index) => {
        const descriptor = descriptors[index];
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else Reflect.deleteProperty(globalThis, key);
      });
    },
  };
}

async function chooseWebpAndSave() {
  const dialog = testDom.window.document.querySelector(
    '[data-testid="terminal-recording-export"]',
  )!;
  const webp = Array.from(dialog.querySelectorAll<HTMLButtonElement>('button[role="radio"]')).find(
    (button) => button.textContent?.startsWith("WebP"),
  );
  assert.ok(webp);
  await act(async () => webp.click());
  const save = Array.from(dialog.querySelectorAll<HTMLButtonElement>("button")).find((button) =>
    button.textContent?.includes("Save"),
  );
  assert.ok(save);
  await act(async () => save.click());
}

test("Discard during asynchronous WebP encoding does not admit a save", async () => {
  const canvas = controlledCanvas("success");
  const sessionId = "row-1262-discard-webp";
  stoppedRecording(sessionId);
  let saves = 0;
  const previousToasts =
    testDom.window.document.querySelector("#orvlet-toast-host")?.textContent ?? "";
  const { root, container } = setupRoot();
  try {
    await act(async () =>
      renderDialogs(root, {
        async saveFile() {
          saves += 1;
          return { success: true, path: "/unused.webp" };
        },
      }),
    );
    await chooseWebpAndSave();
    await canvas.started;
    const discard = Array.from(
      testDom.window.document.querySelectorAll<HTMLButtonElement>(
        '[data-testid="terminal-recording-export"] button',
      ),
    ).find((button) => button.textContent === "Discard");
    assert.ok(discard);
    await act(async () => discard.click());
    canvas.release();
    await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
    assert.equal(saves, 0, "discarded encoding never opens a picker or writes a file");
    assert.equal(terminalRecorder.nextStopped(), null);
    assert.equal(
      testDom.window.document.querySelector("#orvlet-toast-host")?.textContent ?? "",
      previousToasts,
    );
  } finally {
    canvas.release();
    await act(async () => root.unmount());
    container.replaceChildren();
    canvas.restore();
    await dismissToast();
  }
});

test("a WebP encoder error retains the recording and does not admit saveFile", async () => {
  const canvas = controlledCanvas("failure");
  const sessionId = "row-1262-webp-error";
  stoppedRecording(sessionId);
  let saves = 0;
  const { root, container } = setupRoot();
  try {
    await act(async () =>
      renderDialogs(root, {
        async saveFile() {
          saves += 1;
          return { success: true };
        },
      }),
    );
    await chooseWebpAndSave();
    await canvas.started;
    canvas.release();
    await waitFor(
      () =>
        (testDom.window.document.querySelector("#orvlet-toast-host")?.textContent ?? "").includes(
          "WebP encoding failed.",
        ),
      "WebP encoding error",
    );
    assert.equal(saves, 0);
    assert.equal(terminalRecorder.nextStopped()?.sessionId, sessionId);
    assert.ok(testDom.window.document.querySelector('[data-testid="terminal-recording-export"]'));
    assert.equal(
      testDom.window.document.querySelector(
        '[data-testid="terminal-recording-export"] [role="status"]',
      ),
      null,
    );
  } finally {
    canvas.release();
    await act(async () => root.unmount());
    container.replaceChildren();
    if (terminalRecorder.nextStopped()?.sessionId === sessionId)
      terminalRecorder.dismissStopped(terminalRecorder.nextStopped()!);
    canvas.restore();
    await dismissToast();
  }
});

test("a discarded admitted save cannot notify or dismiss a newer recording", async () => {
  const sessionId = "row-1262-discard-admitted-save";
  stoppedRecording(sessionId);
  let resolveSave!: (result: { success: boolean; path: string }) => void;
  const result = new Promise<{ success: boolean; path: string }>(
    (resolve) => (resolveSave = resolve),
  );
  const { root, container } = setupRoot();
  try {
    await act(async () => renderDialogs(root, { saveFile: () => result }));
    await exportAsciicast();
    const dialog = testDom.window.document.querySelector(
      '[data-testid="terminal-recording-export"]',
    )!;
    const buttons = Array.from(dialog.querySelectorAll<HTMLButtonElement>("button"));
    await act(async () => buttons.find((button) => button.textContent?.includes("Save"))!.click());
    assert.equal(dialog.querySelector('[role="status"]')?.textContent, "Choose a save location…");
    await act(async () => buttons.find((button) => button.textContent === "Discard")!.click());
    await new Promise((resolve) => setTimeout(resolve, 2));
    stoppedRecording("row-1262-new-owner");
    await act(async () => renderDialogs(root, { saveFile: () => result }));
    await act(async () => {
      resolveSave({ success: true, path: "/already-admitted.cast" });
      await result;
    });
    assert.equal(terminalRecorder.nextStopped()?.sessionId, "row-1262-new-owner");
    assert.ok(testDom.window.document.querySelector('[data-testid="terminal-recording-export"]'));
    assert.doesNotMatch(
      testDom.window.document.querySelector("#orvlet-toast-host")?.textContent ?? "",
      /already-admitted\.cast/u,
    );
  } finally {
    resolveSave({ success: true, path: "/already-admitted.cast" });
    await act(async () => root.unmount());
    container.replaceChildren();
    const pending = terminalRecorder.nextStopped();
    if (pending?.sessionId === "row-1262-new-owner" || pending?.sessionId === sessionId)
      terminalRecorder.dismissStopped(pending);
    await dismissToast();
  }
});

test("production export rejects cancellation during a pending WebP conversion", async () => {
  const canvas = controlledCanvas("success");
  let keepGoing = true;
  try {
    const output = exportRecording({
      recording: {
        cols: 2,
        rows: 2,
        startedAt: 0,
        initialScreen: ["frame"],
        events: [],
        outputChars: 0,
      },
      format: "webp",
      fps: 5,
      theme: {},
      fontFamily: "monospace",
      fontSize: 14,
      shouldContinue: () => keepGoing,
    });
    await canvas.started;
    keepGoing = false;
    canvas.release();
    await assert.rejects(output, /export was cancelled/u);
  } finally {
    canvas.release();
    canvas.restore();
  }
});

test("queued recordings with equal startedAt do not inherit discarded save state", async () => {
  const originalNow = Date.now;
  try {
    Date.now = () => 1790899000000;
    stoppedRecording("row-1262-equal-key-old");
    stoppedRecording("row-1262-equal-key-new");
  } finally { Date.now = originalNow; }
  let resolveSave!: (result: { success: boolean; path: string }) => void;
  const saved = new Promise<{ success: boolean; path: string }>((resolve) => { resolveSave = resolve; });
  const { root, container } = setupRoot();
  try {
    await act(async () => renderDialogs(root, { saveFile: () => saved }));
    await exportAsciicast();
    let dialog = testDom.window.document.querySelector('[data-testid="terminal-recording-export"]')!;
    let buttons = Array.from(dialog.querySelectorAll<HTMLButtonElement>("button"));
    await act(async () => buttons.find((button) => button.textContent?.includes("Save"))!.click());
    await act(async () => buttons.find((button) => button.textContent === "Discard")!.click());
    assert.equal(terminalRecorder.nextStopped()?.sessionId, "row-1262-equal-key-new");
    dialog = testDom.window.document.querySelector('[data-testid="terminal-recording-export"]')!;
    buttons = Array.from(dialog.querySelectorAll<HTMLButtonElement>("button"));
    const newSave = buttons.find((button) => button.textContent?.includes("Save"))!;
    assert.equal(newSave.disabled, false, "the next independent recording must be saveable after discard");
  } finally {
    await act(async () => {
      resolveSave({ success: true, path: "/already-admitted.cast" });
      await saved;
      root.unmount();
    });
    container.replaceChildren();
    let pending = terminalRecorder.nextStopped();
    while (pending?.sessionId.startsWith("row-1262-equal-key-")) {
      terminalRecorder.dismissStopped(pending);
      pending = terminalRecorder.nextStopped();
    }
    await dismissToast();
  }
});
