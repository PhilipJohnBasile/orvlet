// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/modelLibraryFolders.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { createElement, act } from "react";
import { JSDOM } from "jsdom";

test("Library folders add, reorder, remove, report apply failures, and restore the original ID", async () => {
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", {
    url: "http://localhost",
  });
  const globals = globalThis as unknown as Record<string, unknown>;
  const names = [
    "window",
    "document",
    "navigator",
    "HTMLElement",
    "HTMLInputElement",
    "FormData",
    "customElements",
    "IS_REACT_ACT_ENVIRONMENT",
  ];
  const prior = new Map(
    names.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]),
  );
  for (const name of names)
    Object.defineProperty(globalThis, name, {
      configurable: true,
      writable: true,
      value:
        name === "IS_REACT_ACT_ENVIRONMENT"
          ? true
          : (dom.window as unknown as Record<string, unknown>)[name],
    });
  const { createRoot } = await import("react-dom/client");
  const { ModelLibraryFolders } =
    await import("../src/settings/model-library/ModelLibraryFolders.js");
  const root = createRoot(dom.window.document.getElementById("root")!);
  let folders = [{ id: "a", path: "/a" }];
  let supported = true,
    fail = false;
  let chosenFolder: string | undefined = "/b";
  let pickCount = 0;
  const saved: unknown[] = [],
    revealed: string[] = [];
  let missingFolders: Array<{ id: string; modelCount: number }> = [];
  const render = () =>
    root.render(
      createElement(ModelLibraryFolders, {
        folders,
        status: [
          { id: "a", path: "/a", state: "unavailable", modelCount: 0, detail: "Volume offline" },
        ],
        missingFolders,
        supported,
        scanning: false,
        onChoose: async () => {
          pickCount++;
          return chosenFolder;
        },
        onReveal: async (path) => {
          revealed.push(path);
        },
        onSave: async (next) => {
          if (fail) throw new Error("Scan could not apply");
          saved.push(next);
          folders = next;
          render();
        },
      }),
    );
  const buttons = () => Array.from(dom.window.document.querySelectorAll("button"));
  const labelled = (label: string) =>
    buttons().find((button) => button.getAttribute("aria-label") === label)!;
  try {
    await act(async () => render());
    assert.match(dom.window.document.body.textContent!, /Unavailable.*Volume offline/);
    await act(async () =>
      buttons()
        .find((button) => button.textContent === "Add folder…")!
        .click(),
    );
    assert.equal(folders.length, 2);
    const secondId = folders[1]!.id;
    await act(async () => labelled("Move folder 2 up").click());
    assert.deepEqual(
      folders.map((folder) => folder.id),
      [secondId, "a"],
    );
    await act(async () => labelled("Show library folder 1 in Finder").click());
    assert.deepEqual(revealed, ["/b"]);
    await act(async () =>
      buttons()
        .find((button) => button.textContent === "Remove")!
        .click(),
    );
    assert.deepEqual(folders, [{ id: "a", path: "/a" }]);
    assert.equal(saved.length, 3);
    fail = true;
    await act(async () =>
      buttons()
        .find((button) => button.textContent === "Remove")!
        .click(),
    );
    assert.match(
      dom.window.document.querySelector('[role="alert"]')!.textContent!,
      /Scan could not apply/,
    );
    assert.equal(folders.length, 1);
    fail = false;
    folders = [];
    missingFolders = [{ id: "my-models", modelCount: 25 }];
    await act(async () => render());
    const missingBanner = dom.window.document.querySelector('[data-testid="missing-library-folders"]')!;
    assert.ok(missingBanner, "missing folder banner renders for unregistered saved library IDs");
    assert.match(missingBanner.textContent!, /25.*my-models/);
    chosenFolder = undefined;
    await act(async () =>
      dom.window.document
        .querySelector<HTMLButtonElement>('[data-testid="restore-missing-library-folder-my-models"]')!
        .click(),
    );
    assert.deepEqual(folders, [], "cancelling one-click restore picker leaves settings alone");
    chosenFolder = "/Volumes/ExternalModels/Models";
    await act(async () =>
      dom.window.document
        .querySelector<HTMLButtonElement>('[data-testid="restore-missing-library-folder-my-models"]')!
        .click(),
    );
    assert.deepEqual(folders, [{ id: "my-models", path: chosenFolder }]);
    folders = [];
    missingFolders = [];
    await act(async () => render());
    await act(async () => buttons().find((button) => button.textContent === "Restore folder…")!.click());
    const input = dom.window.document.querySelector<HTMLInputElement>('input[name="folderId"]')!;
    const choose = () => act(async () => buttons().find((button) => button.textContent === "Choose folder…")!.click());
    input.value = "library/my-models";
    const picksBeforeInvalidId = pickCount;
    await choose();
    assert.equal(pickCount, picksBeforeInvalidId);
    assert.match(dom.window.document.querySelector('[role="alert"]')!.textContent!, /Enter the original folder ID/);
    input.value = "my-models";
    chosenFolder = undefined;
    await choose();
    assert.deepEqual(folders, [], "cancelled picker leaves settings alone");
    chosenFolder = "/Volumes/ExternalModels/Models";
    await choose();
    assert.deepEqual(folders, [{ id: "my-models", path: chosenFolder }]);
    assert.equal(
      `library/${folders[0]!.id}/mlx-community--Qwen3.8-27B-4bit`,
      "library/my-models/mlx-community--Qwen3.8-27B-4bit",
    );
    await act(async () => buttons().find((button) => button.textContent === "Restore folder…")!.click());
    dom.window.document.querySelector<HTMLInputElement>('input[name="folderId"]')!.value = "my-models";
    const picksBeforeDuplicate = pickCount;
    await choose();
    assert.equal(pickCount, picksBeforeDuplicate);
    assert.match(dom.window.document.querySelector('[role="alert"]')!.textContent!, /already registered/);
    assert.deepEqual(folders, [{ id: "my-models", path: chosenFolder }]);
    supported = false;
    await act(async () => render());
    assert.equal(buttons().find((button) => button.textContent === "Add folder…")!.disabled, true);
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    for (const name of names) {
      const descriptor = prior.get(name);
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete globals[name];
    }
  }
});
