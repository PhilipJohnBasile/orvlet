import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import {
  WorkspaceEditorWelcome,
  WorkspaceWorkbenchToolbar,
  type WorkspaceWorkbenchToolbarProps,
} from "../src/app-shell/WorkspaceWorkbenchToolbar.js";

const viewNames = ["Chat", "Code"] as const;
const document = testDom.window.document;

function props(calls: string[] = []): WorkspaceWorkbenchToolbarProps {
  return {
    mode: "chat",
    onChat: () => calls.push("Chat"),
    onCode: () => calls.push("Code"),
  };
}

function buttons(container: HTMLElement) {
  return Array.from(container.querySelectorAll<HTMLButtonElement>("button"));
}

function button(container: HTMLElement, label: string) {
  const found = buttons(container).find((item) => item.textContent?.trim() === label);
  assert.ok(found, `Expected a visible labeled ${label} button`);
  return found;
}

test("the toolbar shows only the Chat/Code selector, bound to the shell callbacks", async () => {
  const container = document.getElementById("root")!;
  const root = createRoot(container),
    calls: string[] = [],
    input = props(calls);
  try {
    await act(async () => root.render(<WorkspaceWorkbenchToolbar {...input} />));
    assert.deepEqual(
      buttons(container).map((item) => item.textContent?.trim() || item.getAttribute("aria-label")),
      [...viewNames],
      "the project tools are not toolbar buttons and there is no toolbar overflow menu",
    );
    assert.equal(container.querySelector('[data-testid="workspace-project-tools-menu"]'), null);
    assert.equal(button(container, "Chat").getAttribute("aria-pressed"), "true");
    assert.equal(button(container, "Code").getAttribute("aria-pressed"), "false");
    for (const label of viewNames) await act(async () => button(container, label).click());
    assert.deepEqual(calls, viewNames, "rendering never opens a pane or starts work");
    await act(async () => root.render(<WorkspaceWorkbenchToolbar {...input} mode="code" />));
    assert.equal(button(container, "Chat").getAttribute("aria-pressed"), "false");
    assert.equal(button(container, "Code").getAttribute("aria-pressed"), "true");
    assert.deepEqual(calls, viewNames, "owner updates have no side effects");
  } finally {
    await act(async () => root.unmount());
  }
});

test("the Code-only toolbar is the window bar: one 40px hairline row with one active-state encoding", async () => {
  const container = document.getElementById("root")!;
  const root = createRoot(container);
  try {
    await act(async () => root.render(<WorkspaceWorkbenchToolbar {...props()} />));
    const toolbar = container.querySelector<HTMLElement>(
      '[data-testid="workspace-workbench-toolbar"]',
    );
    assert.ok(toolbar, "Expected the workbench toolbar");
    const tokens = toolbar.className.split(/\s+/u);
    assert.ok(tokens.includes("h-10"), "the bar is 40px high, like every window bar");
    assert.ok(tokens.includes("border-b"), "the bar has the 1px hairline");
    const active = button(container, "Chat");
    assert.equal(active.getAttribute("aria-pressed"), "true");
    assert.equal(
      active.className.includes("after:") || active.className.includes("bg-brand"),
      false,
      "the active mode is a raised surface only: no underline and no brand fill",
    );
  } finally {
    await act(async () => root.unmount());
  }
});

test("a disconnected project explains the disabled Code button while Chat remains available", async () => {
  const container = document.getElementById("root")!;
  const root = createRoot(container),
    calls: string[] = [];
  const reason = "Reconnect this project to open its files and tools.";
  try {
    await act(async () =>
      root.render(
        <WorkspaceWorkbenchToolbar {...props(calls)} mode="code" disabledReason={reason} />,
      ),
    );
    const code = button(container, "Code");
    assert.equal(code.disabled, true);
    const description = code.getAttribute("aria-describedby");
    assert.ok(description);
    assert.equal(document.getElementById(description)?.textContent, reason);
    assert.equal(code.parentElement?.title, reason);
    await act(async () => code.click());
    assert.equal(button(container, "Chat").disabled, false);
    await act(async () => button(container, "Chat").click());
    assert.deepEqual(calls, ["Chat"]);
  } finally {
    await act(async () => root.unmount());
  }
});

test("the editor empty state shows the project and opens actual Files or Search only on request", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container),
    calls: string[] = [];
  const callbacks = { onFiles: () => calls.push("Files"), onSearch: () => calls.push("Search") };
  try {
    await act(async () =>
      root.render(<WorkspaceEditorWelcome projectName="Example project" {...callbacks} />),
    );
    assert.equal(container.querySelector("h2")?.textContent, "No file open");
    assert.match(container.textContent ?? "", /Open a file in Example project to start editing/);
    assert.deepEqual(calls, []);
    await act(async () => button(container, "Open a file").click());
    await act(async () => button(container, "Search project").click());
    assert.deepEqual(calls, ["Files", "Search"]);
    const reason = "The project is disconnected.";
    await act(async () =>
      root.render(
        <WorkspaceEditorWelcome
          projectName="Example project"
          {...callbacks}
          disabledReason={reason}
        />,
      ),
    );
    for (const action of buttons(container)) {
      assert.equal(action.disabled, true);
      const description = action.getAttribute("aria-describedby");
      assert.ok(description);
      assert.equal(testDom.window.document.getElementById(description)?.textContent, reason);
      await act(async () => action.click());
    }
    assert.deepEqual(calls, ["Files", "Search"]);
  } finally {
    await act(async () => root.unmount());
  }
});
