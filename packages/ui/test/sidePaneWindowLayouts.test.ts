// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/sidePaneWindowLayouts.test.ts
// specs/side-pane-layout.md, "Per-window layouts for task windows": a task window is keyed by its
// workspace and task from the page URL, starts from its own stored layout, and writes only its own
// entry; the main layout and other windows' entries stay as they are.
import assert from "node:assert/strict";
import test from "node:test";

const storage = new Map<string, string>();
const fakeLocalStorage = {
  getItem: (key: string) => storage.get(key) ?? null,
  setItem: (key: string, value: string) => void storage.set(key, value),
  removeItem: (key: string) => void storage.delete(key),
  clear: () => storage.clear(),
  key: (index: number) => [...storage.keys()][index] ?? null,
  get length() {
    return storage.size;
  },
};
Object.defineProperty(globalThis, "localStorage", { value: fakeLocalStorage, configurable: true });
const search = `?windowRole=task&initialWorkspacePath=${encodeURIComponent("/Users/me/project")}&initialTaskId=task-42`;
Object.defineProperty(globalThis, "location", { value: { search }, configurable: true });

const MAIN = JSON.stringify({
  version: 1,
  dock: "right",
  lowerKinds: [],
  lowerRatio: 0.5,
  suggestionOffered: false,
});
storage.set("orvlet-side-pane-regions:v1", MAIN);
// This pop-out was docked left with Background tasks below before the relaunch; another pop-out has
// its own entry.
storage.set(
  "orvlet-side-pane-window-layouts:v1",
  JSON.stringify({
    version: 1,
    entries: {
      "task:/Users/me/project\ntask-42": {
        layout: {
          version: 1,
          dock: "left",
          lowerKinds: ["background-tasks"],
          lowerRatio: 0.3,
          suggestionOffered: true,
        },
        usedAt: 10,
      },
      "task:/Users/me/other\ntask-7": {
        layout: {
          version: 1,
          dock: "right",
          lowerKinds: ["terminal"],
          lowerRatio: 0.6,
          suggestionOffered: false,
        },
        usedAt: 5,
      },
    },
  }),
);

const layoutStore = await import("../src/lib/sidePaneRegionLayoutStore.js");

function stored() {
  const entries = JSON.parse(
    storage.get(layoutStore.SIDE_PANE_WINDOW_LAYOUTS_STORAGE_KEY) ?? '{"entries":{}}',
  ).entries as Record<
    string,
    { layout: { dock: string; lowerKinds: string[]; lowerRatio: number }; usedAt: number }
  >;
  for (const [key, raw] of storage) {
    if (!key.startsWith(layoutStore.SIDE_PANE_WINDOW_LAYOUT_STORAGE_PREFIX)) continue;
    const windowKey = decodeURIComponent(
      key.slice(layoutStore.SIDE_PANE_WINDOW_LAYOUT_STORAGE_PREFIX.length, key.lastIndexOf(":")),
    );
    entries[windowKey] = JSON.parse(raw);
  }
  return { entries };
}

test("window keys come from the task window's URL; main windows use the main layout", () => {
  assert.equal(
    layoutStore.sidePaneLayoutWindowKey("task", search),
    "task:/Users/me/project\ntask-42",
  );
  assert.equal(layoutStore.sidePaneLayoutWindowKey("main", search), null);
  assert.equal(
    layoutStore.sidePaneLayoutWindowKey("task", "?windowRole=task"),
    null,
    "no task id: no key",
  );
  // A New Window is keyed by its window key (specs/side-pane-layout.md, "Per-window layouts for New Windows").
  const key = "5f0c4a52-3b0e-4c3f-9a51-2f6d9a1b7c10";
  assert.equal(layoutStore.sidePaneLayoutWindowKey("main", `?mainWindowKey=${key}`), `main:${key}`);
  assert.equal(
    layoutStore.sidePaneLayoutWindowKey("main", "?mainWindowKey=not-a-uuid"),
    null,
    "only a UUID is a key",
  );
  assert.equal(
    layoutStore.sidePaneLayoutWindowKey("main", "?restoreSession=false"),
    null,
    "the first window has no key",
  );
});

test("each New Window keeps its own entry beside the others", () => {
  const storage = new Map<string, string>();
  const fake = {
    getItem: (name: string) => storage.get(name) ?? null,
    setItem: (name: string, value: string) => void storage.set(name, value),
    key: (index: number) => [...storage.keys()][index] ?? null,
    removeItem: (name: string) => void storage.delete(name),
    get length() {
      return storage.size;
    },
  };
  const base = layoutStore.DEFAULT_SIDE_PANE_REGION_LAYOUT;
  layoutStore.writeWindowSidePaneRegionLayout("main:a", { ...base, dock: "left" }, fake, 1);
  layoutStore.writeWindowSidePaneRegionLayout("main:b", { ...base, lowerRatio: 0.7 }, fake, 2);
  assert.equal(layoutStore.readInitialSidePaneRegionLayout("main:a", fake).dock, "left");
  assert.equal(layoutStore.readInitialSidePaneRegionLayout("main:b", fake).dock, "right");
  assert.equal(layoutStore.readInitialSidePaneRegionLayout("main:b", fake).lowerRatio, 0.7);
  assert.equal(
    layoutStore.readInitialSidePaneRegionLayout("main:c", fake).dock,
    "right",
    "no entry: the main layout",
  );
});

test("a restored task window starts from its own layout, not the main one", () => {
  const state = layoutStore.useSidePaneRegionLayoutStore.getState();
  assert.equal(state.dock, "left");
  assert.deepEqual(state.lowerKinds, ["background-tasks"]);
  assert.equal(state.lowerRatio, 0.3);
});

test("changes are written to this window's entry only", () => {
  const store = layoutStore.useSidePaneRegionLayoutStore;
  store.getState().setDock("right");
  store.getState().setDirection("horizontal");
  store.getState().setKindRegion("browser", "lower");
  store.getState().setLowerRatio(0.45);
  assert.equal(storage.get("orvlet-side-pane-regions:v1"), MAIN, "the main layout is untouched");
  const entries = stored().entries;
  const mine = entries["task:/Users/me/project\ntask-42"]!;
  assert.equal(mine.layout.dock, "right");
  assert.deepEqual(mine.layout.lowerKinds, ["background-tasks", "browser"]);
  assert.equal(mine.layout.lowerRatio, 0.45);
  assert.deepEqual(
    entries["task:/Users/me/other\ntask-7"]!.layout.lowerKinds,
    ["terminal"],
    "other windows kept",
  );
  // A relaunch reads it back for this window.
  assert.deepEqual(
    layoutStore.readInitialSidePaneRegionLayout(
      "task:/Users/me/project\ntask-42",
      fakeLocalStorage,
    ),
    {
      dock: "right",
      direction: "horizontal",
      lowerKinds: ["background-tasks", "browser"],
      lowerRatio: 0.45,
      suggestionOffered: true,
    },
  );
});

test("a window without an entry falls back to the main layout; corrupt values are ignored", () => {
  const memory = new Map<string, string>([
    [
      "orvlet-side-pane-regions:v1",
      JSON.stringify({ version: 1, dock: "left", lowerKinds: ["terminal"], lowerRatio: 0.7 }),
    ],
  ]);
  const target = {
    getItem: (key: string) => memory.get(key) ?? null,
    setItem: (key: string, value: string) => void memory.set(key, value),
    key: (index: number) => [...memory.keys()][index] ?? null,
    removeItem: (key: string) => void memory.delete(key),
    get length() {
      return memory.size;
    },
  };
  assert.equal(layoutStore.readInitialSidePaneRegionLayout("task:/x\ny", target).dock, "left");
  memory.set(layoutStore.SIDE_PANE_WINDOW_LAYOUTS_STORAGE_KEY, "{broken");
  assert.equal(layoutStore.readInitialSidePaneRegionLayout("task:/x\ny", target).dock, "left");
  layoutStore.writeWindowSidePaneRegionLayout(
    "task:/x\ny",
    layoutStore.DEFAULT_SIDE_PANE_REGION_LAYOUT,
    target,
    1,
  );
  assert.equal(layoutStore.readWindowSidePaneRegionLayout("task:/x\ny", target)?.dock, "right");
});

test("at most 64 window layouts are kept, least recently used dropped first", () => {
  const memory = new Map<string, string>();
  const target = {
    getItem: (key: string) => memory.get(key) ?? null,
    setItem: (key: string, value: string) => void memory.set(key, value),
    key: (index: number) => [...memory.keys()][index] ?? null,
    removeItem: (key: string) => void memory.delete(key),
    get length() {
      return memory.size;
    },
  };
  for (let index = 0; index < 70; index += 1) {
    layoutStore.writeWindowSidePaneRegionLayout(
      `task:/w\n${index}`,
      { ...layoutStore.DEFAULT_SIDE_PANE_REGION_LAYOUT, lowerRatio: 0.2 + (index % 5) / 10 },
      target,
      1_000 + index,
    );
  }
  const entries = Object.fromEntries(
    [...memory]
      .filter(([key]) => key.startsWith(layoutStore.SIDE_PANE_WINDOW_LAYOUT_STORAGE_PREFIX))
      .map(([key, raw]) => [
        decodeURIComponent(
          key.slice(
            layoutStore.SIDE_PANE_WINDOW_LAYOUT_STORAGE_PREFIX.length,
            key.lastIndexOf(":"),
          ),
        ),
        JSON.parse(raw),
      ]),
  );
  assert.equal(Object.keys(entries).length, layoutStore.MAX_SIDE_PANE_WINDOW_LAYOUTS);
  assert.equal(entries["task:/w\n0"], undefined, "the oldest was dropped");
  assert.ok(entries["task:/w\n69"], "the newest was kept");
});
