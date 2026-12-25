import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type {
  ComputerUsePreviewFrame,
  ComputerUsePreviewState,
  IPlatformService,
} from "@orvlet/shared";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { ComputerUsePreviewPanel } from "../src/computer-use/ComputerUsePreviewPanel.js";
import type { BrowserUseSidePaneTab } from "../src/lib/workspaceSidePane.js";

const container = testDom.window.document.getElementById("root")!;
const storageKey = "orvlet-computer-use-preview-collapsed:v1";
const scope = { sessionId: "task-a", workspaceKey: "/work/project-a" };

test("an unavailable refresh clears the last image until a valid frame recovers", async () => {
  testDom.window.localStorage.removeItem(storageKey);
  let stateListener: ((state: ComputerUsePreviewState) => void) | undefined;
  let frameListener: ((frame: ComputerUsePreviewFrame) => void) | undefined;
  let resolveInitialState!: (state: ComputerUsePreviewState) => void;
  const initialState = new Promise<ComputerUsePreviewState>((resolve) => {
    resolveInitialState = resolve;
  });
  const platform = {
    getComputerUsePreviewState: async (): Promise<ComputerUsePreviewState> => initialState,
    onComputerUsePreviewState: (callback: (state: ComputerUsePreviewState) => void) => {
      stateListener = callback;
      return () => {
        stateListener = undefined;
      };
    },
    onComputerUsePreviewFrame: (callback: (frame: ComputerUsePreviewFrame) => void) => {
      frameListener = callback;
      return () => {
        frameListener = undefined;
      };
    },
    setComputerUsePreviewWanted: () => {},
    stopComputerUse: async () => {},
  } as unknown as IPlatformService;
  const root = createRoot(container);
  const frame: ComputerUsePreviewFrame = {
    app: "TextEdit",
    ...scope,
    mimeType: "image/jpeg",
    data: "dGh1bWIx",
    width: 800,
    height: 600,
    capturedAt: 1_790_756_000_000,
    source: "preview",
  };

  try {
    await act(async () =>
      root.render(
        <PlatformProvider platform={platform}>
          <ComputerUsePreviewPanel scope={scope} workspacePath={scope.workspaceKey} browserTab={null} onOpenBrowser={() => {}} />
        </PlatformProvider>,
      ),
    );
    assert.equal(container.querySelector("img"), null);

    await act(async () => stateListener?.({ status: "live", app: "TextEdit", ...scope }));
    await act(async () => frameListener?.(frame));
    assert.equal(
      container.querySelector("img")?.getAttribute("src"),
      "data:image/jpeg;base64,dGh1bWIx",
    );

    await act(async () => frameListener?.({ ...frame, sessionId: "task-b", data: "b3RoZXI=" }));
    assert.equal(container.querySelector("img"), null, "a stale frame from another task must be hidden");
    await act(async () => frameListener?.(frame));
    assert.equal(container.querySelector("img")?.getAttribute("src"), "data:image/jpeg;base64,dGh1bWIx");

    await act(async () => stateListener?.({ status: "unavailable", app: "TextEdit", ...scope }));
    assert.equal(container.querySelector("img"), null, "a stale thumbnail must not remain visible");
    assert.match(container.textContent ?? "", /old picture was cleared/u);
    await act(async () => {
      resolveInitialState({ status: "live", app: "TextEdit", ...scope });
      await initialState;
    });
    assert.equal(
      container.querySelector("img"),
      null,
      "an older initial read must not undo an unavailable event",
    );

    await act(async () => {
      frameListener?.({ ...frame, data: "dGh1bWIy", capturedAt: frame.capturedAt + 1_500 });
      stateListener?.({ status: "live", app: "TextEdit", ...scope });
    });
    assert.equal(
      container.querySelector("img")?.getAttribute("src"),
      "data:image/jpeg;base64,dGh1bWIy",
    );
    assert.doesNotMatch(container.textContent ?? "", /out of date/u);

    await act(async () => stateListener?.({ status: "permission-missing", app: "TextEdit", ...scope }));
    assert.equal(
      container.querySelector("img"),
      null,
      "permission loss must also clear the old screenshot",
    );
    assert.match(container.textContent ?? "", /Screen Recording permission/u);
  } finally {
    await act(async () => root.unmount());
  }
});

/** A platform whose preview events the test drives, recording the folders it was asked to open. */
function previewPlatform(openResults: Array<{ success: boolean; error?: string } | Error>) {
  let stateListener: ((state: ComputerUsePreviewState) => void) | undefined;
  // Like Main, the initial read returns the latest state sent to this window.
  let latest: ComputerUsePreviewState = { status: "idle", app: null, sessionId: null, workspaceKey: null };
  const opened: string[] = [];
  const platform = {
    getComputerUsePreviewState: async (): Promise<ComputerUsePreviewState> => latest,
    onComputerUsePreviewState: (callback: (state: ComputerUsePreviewState) => void) => {
      stateListener = callback;
      return () => {
        stateListener = undefined;
      };
    },
    onComputerUsePreviewFrame: () => () => {},
    setComputerUsePreviewWanted: () => {},
    stopComputerUse: async () => {},
    openInFileManager: async (path: string) => {
      opened.push(path);
      const next = openResults.shift() ?? { success: true };
      if (next instanceof Error) throw next;
      return next;
    },
  } as unknown as IPlatformService;
  const emit = (state: ComputerUsePreviewState) => {
    latest = state;
    stateListener?.(state);
  };
  return { platform, opened, emit };
}

function buttonNamed(name: string): HTMLButtonElement | undefined {
  return [...container.querySelectorAll("button")].find((button) => button.textContent?.trim() === name);
}

// Compare text and presence, never DOM nodes: a failed assertion would print the whole jsdom tree.
const alertText = (): string | null => container.querySelector('[role="alert"]')?.textContent?.trim() ?? null;
const present = (selector: string): boolean => container.querySelector(selector) !== null;

const browserTab: BrowserUseSidePaneTab = {
  id: "browser-use:tab-a",
  type: "browser-use",
  ownerTaskId: "task-a",
  workspaceKey: scope.workspaceKey,
  sessionId: "task-a",
  tabId: "tab-a",
  partition: "persist:orvlet-browser-task-task-a",
  title: "Release checklist",
};

test("the selected task's panel opens its own workspace folder and its own browser tab", async () => {
  testDom.window.localStorage.removeItem(storageKey);
  const { platform, opened, emit } = previewPlatform([{ success: false, error: "Finder refused /work/project-a" }, { success: true }]);
  const browserOpens: string[] = [];
  const root = createRoot(container);
  const render = (props: { sessionId: string; workspaceKey: string }) =>
    root.render(
      <PlatformProvider platform={platform}>
        <ComputerUsePreviewPanel
          scope={props}
          workspacePath={props.workspaceKey}
          browserTab={props.sessionId === "task-a" ? browserTab : null}
          onOpenBrowser={() => browserOpens.push(browserTab.tabId)}
        />
      </PlatformProvider>,
    );
  try {
    await act(async () => render(scope));
    await act(async () => emit({ status: "live", app: "TextEdit", ...scope }));
    const panel = container.querySelector('[aria-label="Agent computer"]');
    assert.ok(panel, "the agent computer panel is shown while Computer Use acts for this task");
    assert.match(panel.textContent ?? "", /Using TextEdit/u);
    assert.equal(panel.querySelector("code")?.textContent, "/work/project-a");
    assert.match(panel.textContent ?? "", /This Mac/u);
    assert.match(panel.textContent ?? "", /Release checklist/u);

    await act(async () => buttonNamed("Open")!.click());
    assert.deepEqual(browserOpens, ["tab-a"], "Open selects exactly this task's Browser Use tab");

    await act(async () => buttonNamed("Open in Finder")!.click());
    assert.deepEqual(opened, ["/work/project-a"], "Open in Finder opens exactly the task's workspace folder");
    assert.equal(alertText(), "The workspace folder could not be opened.", "the platform's error text is not shown");

    await act(async () => buttonNamed("Open in Finder")!.click());
    assert.deepEqual(opened, ["/work/project-a", "/work/project-a"]);
    assert.equal(alertText(), null, "a successful retry clears the failure");
  } finally {
    await act(async () => root.unmount());
  }
});

test("a late Open in Finder failure never shows on another task, and another task's activity hides this context", async () => {
  testDom.window.localStorage.removeItem(storageKey);
  let rejectOpen!: (error: Error) => void;
  const pending = new Promise<{ success: boolean }>((_resolve, reject) => {
    rejectOpen = reject;
  });
  const { platform, emit } = previewPlatform([]);
  (platform as unknown as { openInFileManager: (path: string) => Promise<{ success: boolean }> }).openInFileManager =
    () => pending;
  const other = { sessionId: "task-b", workspaceKey: "/work/project-b" };
  const root = createRoot(container);
  const render = (current: { sessionId: string; workspaceKey: string }) =>
    root.render(
      <PlatformProvider platform={platform}>
        <ComputerUsePreviewPanel
          scope={current}
          workspacePath={current.workspaceKey}
          browserTab={current.sessionId === "task-a" ? browserTab : null}
          onOpenBrowser={() => {}}
        />
      </PlatformProvider>,
    );
  try {
    await act(async () => render(scope));
    await act(async () => emit({ status: "live", app: "TextEdit", ...scope }));
    await act(async () => buttonNamed("Open in Finder")!.click());

    await act(async () => render(other));
    const status = container.querySelector('[aria-label="Computer Use status"]');
    assert.match(status?.textContent ?? "", /Computer Use is active in another task\./u);
    assert.ok(buttonNamed("Stop"), "another task's activity can still be stopped");
    assert.equal(present('[aria-label="Agent computer"]'), false);
    assert.doesNotMatch(container.textContent ?? "", /\/work\/project-a|Release checklist/u);
    assert.equal(present("img"), false);

    await act(async () => {
      rejectOpen(new Error("late"));
      await pending.catch(() => {});
    });
    await act(async () => emit({ status: "live", app: "Preview", ...other }));
    assert.equal(present('[aria-label="Agent computer"]'), true);
    assert.equal(container.querySelector("code")?.textContent, "/work/project-b");
    assert.equal(alertText(), null, "the first task's late failure is not shown here");
    assert.match(container.textContent ?? "", /No Browser Use tab for this task yet/u);
  } finally {
    await act(async () => root.unmount());
  }
});
