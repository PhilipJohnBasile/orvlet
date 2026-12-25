// Run: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/editorClipsAction.v153.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { undo } from "@codemirror/commands";
import { EditorView } from "@codemirror/view";
import type { IServiceAccessor } from "@orvlet/services";
import type { ContextualClip } from "@orvlet/shared";
import { ServiceProvider } from "../src/hooks/useServices.js";
import {
  registerBaseWorkspaceServices,
  useRemoteWorkspaceSessionStore,
} from "../src/store/remoteWorkspaceSessionStore.js";
import { EditorClipsAction } from "../src/file-editor/EditorClipsAction.js";
import { CodeEditorView, type CodeEditorHandle } from "../src/file-editor/CodeEditorView.js";
import { TerminalClipsDialog } from "../src/terminal/TerminalClipsDialog.js";
import {
  createTerminalInstanceEntry,
  terminalInstanceRegistry,
} from "../src/terminal/terminalInstanceRegistry.js";
import { DEFAULT_FILE_EDITOR_SETTINGS } from "../src/lib/fileEditorSettings.js";
import type { Terminal } from "@xterm/xterm";

// CodeMirror checks the native Window constructor while measuring its viewport; domGlobals keeps
// its global surface small for most UI tests.
Object.defineProperty(globalThis, "Window", { value: testDom.window.Window, configurable: true });
Object.defineProperty(testDom.window.Range.prototype, "getClientRects", { value: () => [] });
Object.defineProperty(testDom.window.Range.prototype, "getBoundingClientRect", {
  value: () => ({ left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0 }),
});

const clip = (overrides: Partial<ContextualClip> = {}): ContextualClip => ({
  id: "clip-v153-row-1053",
  title: "Create a greeting",
  content: "const ${1:name} = '${2:greeting}';",
  scope: "editor",
  createdAt: "2026-09-30T12:00:00.000Z",
  updatedAt: "2026-09-30T12:00:00.000Z",
  ...overrides,
});

const flush = async () => {
  for (let index = 0; index < 4; index += 1)
    await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
};

function workbenchService(clips: ContextualClip[]) {
  return {
    listClips: async () => ({ clips }),
    saveClip: async ({ clip: saved }: { clip: ContextualClip }) => ({ clip: saved }),
    deleteClip: async () => ({ removed: true }),
  };
}

function buttonByText(text: string): HTMLButtonElement {
  const button = [...testDom.window.document.querySelectorAll<HTMLButtonElement>("button")].find(
    (candidate) => candidate.textContent?.trim() === text,
  );
  assert.ok(button, `expected button ${text}`);
  return button;
}

function setInputValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(
    testDom.window.HTMLInputElement.prototype,
    "value",
  )?.set;
  assert.ok(setter);
  setter.call(input, value);
  input.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
}

test("the editor clip action loads a window-local clip and replaces the selected draft range", async () => {
  const document = testDom.window.document;
  const container = document.getElementById("root")!;
  const root = createRoot(container);
  const editorRef = React.createRef<CodeEditorHandle>();
  const initialText = "// TODO\n";

  const baseServices = {
    terminalWorkbenchService: workbenchService([clip()]),
  } as unknown as IServiceAccessor;
  // While a remote workspace is active, clip data continues to come from this window's base Local Host.
  const remoteServices = {
    terminalWorkbenchService: {
      listClips: async () => {
        throw new Error("clip listing must stay on the base Local Host");
      },
    },
  } as unknown as IServiceAccessor;
  registerBaseWorkspaceServices(baseServices);

  await act(async () =>
    root.render(
      <ServiceProvider services={remoteServices}>
        <CodeEditorView
          handleRef={editorRef}
          fileName="notes.txt"
          path="/remote/work/notes.txt"
          workspacePath="/remote/work"
          workspaceIdentity="remote:ssh:host:/remote/work"
          text={initialText}
          baseText={initialText}
          baseVersion="version-1"
          indentUnit="  "
          fontSizePx={14}
          dark={false}
          settings={DEFAULT_FILE_EDITOR_SETTINGS}
          gitService={null}
          blameLabels={{ notCommitted: "Not committed" }}
          vim={{
            save: async () => true,
            isDirty: () => false,
            close: () => undefined,
            discard: () => undefined,
          }}
          onChange={() => undefined}
          onFocus={() => undefined}
          onSelectionChange={() => undefined}
          onComposingChange={() => undefined}
          onStatus={() => undefined}
          onVimModeChange={() => undefined}
        />
        <EditorClipsAction editorRef={editorRef} />
      </ServiceProvider>,
    ),
  );
  try {
    await flush();
    const insertClipButton = container.querySelector<HTMLButtonElement>(
      "[data-testid=file-editor-insert-clip]",
    );
    assert.ok(
      insertClipButton,
      "the mounted editor action is visible with the remote workspace service active",
    );
    const content = container.querySelector<HTMLElement>("[data-testid=file-editor-content]");
    assert.ok(content, "the production CodeMirror view is mounted");
    const view = EditorView.findFromDOM(content);
    assert.ok(view);
    await act(async () => view.dispatch({ selection: { anchor: 0, head: "// TODO".length } }));
    let focusCount = 0;
    const handle = editorRef.current!;
    const focus = handle.focus.bind(handle);
    editorRef.current = {
      ...handle,
      focus: () => {
        focusCount += 1;
        focus();
      },
    };

    insertClipButton.focus();
    await act(async () => insertClipButton.click());
    await flush();

    assert.equal(
      document
        .querySelector("[data-testid=terminal-clips]")
        ?.textContent?.includes("Create a greeting"),
      true,
    );
    const name = document.querySelector<HTMLInputElement>('input[aria-label="name"]')!;
    const greeting = document.querySelector<HTMLInputElement>('input[aria-label="greeting"]')!;
    await act(async () => {
      setInputValue(name, "userName");
      setInputValue(greeting, "hello");
    });
    await act(async () => buttonByText("Insert").click());
    await flush();

    assert.equal(editorRef.current!.getText(), "const userName = 'hello';\n");
    assert.equal(focusCount, 1, "successful insertion returns focus to the editor");
    assert.equal(
      document.querySelector("[data-testid=terminal-clips]"),
      null,
      "successful insertion closes the picker",
    );
    assert.equal(
      document.activeElement,
      view.contentDOM,
      "focus stays in the editor after the modal releases it",
    );
    assert.equal(undo(view), true, "the clip insertion is one undoable editor transaction");
    assert.equal(editorRef.current!.getText(), initialText);
  } finally {
    await act(async () => root.unmount());
    useRemoteWorkspaceSessionStore.setState({ baseServices: null });
    container.replaceChildren();
  }
});

test("terminal clip insertion writes text but never sends Return", async () => {
  const document = testDom.window.document;
  const container = document.getElementById("root")!;
  const root = createRoot(container);
  const terminalWrites: string[] = [];
  let focusCount = 0;
  const terminalSurface = document.createElement("div");
  terminalSurface.tabIndex = 0;
  document.body.append(terminalSurface);
  const term = {
    modes: { bracketedPasteMode: false },
    input: (text: string) => terminalWrites.push(text),
    focus: () => {
      focusCount += 1;
      terminalSurface.focus();
    },
  } as unknown as Terminal;
  const entry = createTerminalInstanceEntry({
    sessionId: "session-v153-row-1053",
    terminalId: "terminal-v153-row-1053",
    term,
    services: {} as IServiceAccessor,
    workspaceKey: "/work/project",
    cwd: "/work/project",
    label: "Project shell",
    shell: "zsh",
    shellIntegration: null,
    tracker: {} as never,
    surface: "panel",
  });
  const unregister = terminalInstanceRegistry.register(entry);
  const services = {
    terminalWorkbenchService: workbenchService([
      clip({
        id: "clip-v153-terminal",
        title: "Say hello",
        content: "echo hello",
        scope: "global",
      }),
    ]),
  } as unknown as IServiceAccessor;

  function Harness() {
    const [open, setOpen] = React.useState(false);
    return (
      <ServiceProvider services={services}>
        <button onClick={() => setOpen(true)}>Open terminal clips</button>
        <TerminalClipsDialog
          open={open}
          onOpenChange={setOpen}
          destination={{
            kind: "terminal",
            workspaceKey: "/work/project",
            activeSessionId: entry.sessionId,
          }}
        />
      </ServiceProvider>
    );
  }
  await act(async () => root.render(<Harness />));
  try {
    const opener = buttonByText("Open terminal clips");
    opener.focus();
    await act(async () => opener.click());
    await flush();
    assert.equal(
      document.querySelector("[data-testid=terminal-clips]")?.textContent?.includes("Say hello"),
      true,
    );
    await act(async () => buttonByText("Insert").click());
    await flush();
    assert.deepEqual(terminalWrites, ["echo hello"]);
    assert.equal(
      terminalWrites.some((text) => text.includes("\r")),
      false,
    );
    assert.equal(focusCount, 2, "terminal focus is restored after the controlled modal closes");
    assert.equal(document.activeElement, terminalSurface);
    assert.equal(document.querySelector("[data-testid=terminal-clips]"), null);

    opener.focus();
    await act(async () => opener.click());
    await flush();
    await act(async () => buttonByText("Close").click());
    await flush();
    assert.equal(
      document.activeElement,
      opener,
      "cancel restores the opener without a stale insertion callback",
    );
    assert.equal(focusCount, 2, "cancel never focuses or writes to the terminal");
    assert.deepEqual(terminalWrites, ["echo hello"]);
  } finally {
    await act(async () => root.unmount());
    unregister();
    terminalSurface.remove();
    container.replaceChildren();
  }
});
