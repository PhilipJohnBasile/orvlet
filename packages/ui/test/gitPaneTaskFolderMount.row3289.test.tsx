import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import React, { act, useState } from "react";
import { createRoot } from "react-dom/client";
import type { TaskFolderLaunchPickerProps } from "../src/workspace/TaskFolderLaunchPicker.js";
import { GitPaneTaskFolderSection } from "../src/GitPane/GitPaneTaskFolderSection.js";
import { readFile } from "node:fs/promises";

function fixture(t: TestContext) {
  const container = testDom.window.document.createElement("div");
  testDom.window.document.body.append(container);
  const root = createRoot(container);
  t.after(async () => { await act(async () => root.unmount()); container.remove(); });
  return { container, render: async (node: React.ReactNode) => act(async () => root.render(node)) };
}

function button(container: ParentNode, text: string) {
  const found = [...container.querySelectorAll("button")].find((item) => item.textContent?.trim() === text);
  assert.ok(found, `Expected ${text} button`);
  return found;
}

test("row 3289: GitPane task-folder mount is optional and its picker preserves subset paths", async (t) => {
  const source = await readFile(new URL("../src/GitPane.tsx", import.meta.url), "utf8");
  assert.match(source, /taskFolder \? <GitPaneTaskFolderSection \{\.\.\.taskFolder\} \/> : \(\s*<GitPaneTaskFolderPanel/u);

  const { container, render } = fixture(t);
  const launched: Parameters<TaskFolderLaunchPickerProps["onLaunch"]>[0][] = [];
  function Mounted() {
    const [repositories, setRepositories] = useState<string[]>();
    return <GitPaneTaskFolderSection launch={{
      projectKey: "remote:ssh:alpha:/project",
      trackedRepositories: [{ path: "/repo/a", name: "A" }, { path: "/repo/b", name: "B" }],
      repositories, onRepositoriesChange: setRepositories, onAddRepository: () => {},
      onLaunch: (selection) => launched.push(selection),
    }} />;
  }
  await render(<Mounted />);
  const toggles = container.querySelectorAll<HTMLButtonElement>('[role="checkbox"]');
  await act(async () => toggles[1]!.click());
  await act(async () => button(container, "Launch task folder").click());
  assert.deepEqual(launched, [{ trackedFolders: ["/repo/a", "/repo/b"], repositories: ["/repo/a"] }]);
});
