import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { JSDOM } from "jsdom";
import {
  DEFAULT_SIDE_PANE_REGION_LAYOUT as base,
  MAX_SIDE_PANE_WINDOW_LAYOUTS,
  SIDE_PANE_REGION_LAYOUT_STORAGE_KEY as mainKey,
  SIDE_PANE_WINDOW_LAYOUTS_STORAGE_KEY as legacyKey,
  SIDE_PANE_WINDOW_LAYOUT_STORAGE_PREFIX as prefix,
  readInitialSidePaneRegionLayout as read,
  writeWindowSidePaneRegionLayout as write,
} from "../src/lib/sidePaneRegionLayoutStore.js";

const a = "main:46c69008-d9b8-45e3-a6b2-4e5813bba61a";
const b = "main:9b105851-48d7-484e-9ac3-10e9eaebac31";
const first = {
  ...base,
  dock: "left" as const,
  direction: "horizontal" as const,
  lowerKinds: ["background-tasks" as const],
  lowerRatio: 0.3,
};
const second = {
  ...base,
  lowerKinds: ["terminal" as const],
  lowerRatio: 0.7,
  suggestionOffered: true,
};
const execute = promisify(execFile);

function isolatedStorage(t: test.TestContext): Storage {
  const dom = new JSDOM("", { url: "http://row421.local" });
  t.after(() => dom.window.close());
  return dom.window.localStorage;
}

function recordKey(windowKey: string): string {
  return `${prefix}${encodeURIComponent(windowKey)}:6490b97b-9a7d-44a0-b1cb-2d07c846f93d`;
}

function independentKeys(storage: Storage): string[] {
  return Array.from({ length: storage.length }, (_, index) => storage.key(index)!).filter((key) =>
    key.startsWith(prefix),
  );
}

function windowRecords(storage: Storage, windowKey: string): string[] {
  return independentKeys(storage).filter((key) =>
    key.startsWith(`${prefix}${encodeURIComponent(windowKey)}:`),
  );
}

test("interleaved writes from two renderers preserve both independently keyed layouts", (t) => {
  const storage = isolatedStorage(t);
  const originalMain = JSON.stringify({ version: 1, ...base });
  storage.setItem(mainKey, originalMain);
  let interleaved = false;
  const writerA = {
    getItem: storage.getItem.bind(storage),
    setItem(key: string, value: string) {
      if (!interleaved) {
        interleaved = true;
        write(b, second, storage, 2);
      }
      storage.setItem(key, value);
    },
    key: storage.key.bind(storage),
    removeItem: storage.removeItem.bind(storage),
    get length() {
      return storage.length;
    },
  };
  write(a, first, writerA, 1);
  assert.equal(interleaved, true);
  assert.deepEqual(read(a, storage), first);
  assert.deepEqual(read(b, storage), second);
  assert.equal(storage.getItem(mainKey), originalMain);
});

test("legacy preferences remain byte-for-byte intact as each window saves independently", (t) => {
  const storage = isolatedStorage(t);
  const legacy = JSON.stringify({
    version: 1,
    entries: {
      [a]: { layout: { version: 1, ...first }, usedAt: 1 },
      [b]: { layout: { version: 1, ...second }, usedAt: 2 },
    },
  });
  storage.setItem(legacyKey, legacy);
  assert.deepEqual(read(a, storage), first);
  assert.deepEqual(read(b, storage), second);
  write(a, { ...first, lowerRatio: 0.4 }, storage, 3);
  assert.equal(storage.getItem(legacyKey), legacy);
  assert.deepEqual(read(b, storage), second);
  assert.equal(read(a, storage).lowerRatio, 0.4);
  assert.equal(windowRecords(storage, b).length, 0);
});

test("corrupt or unsupported independent records fall back to the saved legacy window", (t) => {
  const storage = isolatedStorage(t);
  storage.setItem(
    legacyKey,
    JSON.stringify({
      version: 1,
      entries: { [a]: { layout: { version: 1, ...first }, usedAt: 1 } },
    }),
  );
  for (const raw of [
    "{broken",
    "null",
    '{"version":3,"layout":{"version":1}}',
    '{"version":2,"layout":{"version":7}}',
  ]) {
    storage.setItem(recordKey(a), raw);
    assert.deepEqual(read(a, storage), first);
  }
  write(a, second, storage, 2);
  assert.deepEqual(read(a, storage), second);
});

test("the same window key persists separately in different storage areas", (t) => {
  const one = isolatedStorage(t);
  const two = isolatedStorage(t);
  write(a, first, one, 1);
  write(a, first, two, 2);
  assert.deepEqual(read(a, one), first);
  assert.deepEqual(read(a, two), first);
});

test("saving the same layout after retention eviction recreates its missing record", (t) => {
  const storage = isolatedStorage(t);
  write(a, first, storage, 1);
  for (let index = 0; index < MAX_SIDE_PANE_WINDOW_LAYOUTS; index += 1) {
    write(`task:/synthetic/workspace\ntask-${index}`, second, storage, index + 2);
  }
  assert.equal(windowRecords(storage, a).length, 0);
  assert.equal(independentKeys(storage).length, MAX_SIDE_PANE_WINDOW_LAYOUTS);
  write(a, first, storage, 100);
  assert.deepEqual(read(a, storage), first);
  assert.equal(independentKeys(storage).length, MAX_SIDE_PANE_WINDOW_LAYOUTS);
});

test("retention of an old revision cannot erase a newer save published before deletion", (t) => {
  const storage = isolatedStorage(t);
  write(b, second, storage, 1);
  const oldRevision = windowRecords(storage, b)[0]!;
  for (let index = 0; index < MAX_SIDE_PANE_WINDOW_LAYOUTS - 1; index += 1) {
    write(`main:overlap-${index}`, first, storage, index + 2);
  }
  const latest = { ...second, dock: "left" as const, lowerRatio: 0.6 };
  let interleaved = false;
  const writerA = {
    getItem: storage.getItem.bind(storage),
    setItem: storage.setItem.bind(storage),
    key: storage.key.bind(storage),
    get length() {
      return storage.length;
    },
    removeItem(key: string) {
      if (key === oldRevision && !interleaved) {
        interleaved = true;
        write(b, latest, storage, 101);
        assert.deepEqual(
          read(b, storage),
          latest,
          "B's newer save completed before A deletes its snapshot",
        );
      }
      storage.removeItem(key);
    },
  };
  write(a, first, writerA, 100);
  assert.equal(interleaved, true);
  assert.deepEqual(read(a, storage), first);
  assert.deepEqual(read(b, storage), latest);
  assert.equal(independentKeys(storage).length, MAX_SIDE_PANE_WINDOW_LAYOUTS);
});

test("successive immutable saves advance time when the wall clock goes backwards", (t) => {
  const storage = isolatedStorage(t);
  write(a, first, storage, 10);
  write(a, second, storage, 1);
  assert.deepEqual(read(a, storage), second);
  assert.equal(windowRecords(storage, a).length, 1, "superseded revisions are removed");
  const saved = JSON.parse(storage.getItem(windowRecords(storage, a)[0]!)!);
  assert.equal(saved.usedAt, 11);
});

test("bounded retention preserves unrelated storage and the original legacy object", (t) => {
  const storage = isolatedStorage(t);
  const legacy = '{"version":1,"entries":{"old":{"layout":{"version":1},"usedAt":1}}}';
  storage.setItem(legacyKey, legacy);
  storage.setItem("unrelated-preference", "keep");
  for (let index = 0; index < MAX_SIDE_PANE_WINDOW_LAYOUTS + 6; index += 1) {
    write(`main:retention-${index}`, first, storage, index);
  }
  assert.equal(independentKeys(storage).length, MAX_SIDE_PANE_WINDOW_LAYOUTS);
  assert.equal(windowRecords(storage, "main:retention-0").length, 0);
  assert.equal(windowRecords(storage, "main:retention-69").length, 1);
  assert.equal(storage.getItem("unrelated-preference"), "keep");
  assert.equal(storage.getItem(legacyKey), legacy);
});

test("a quota failure preserves the old layout and permits a later explicit retry", (t) => {
  const storage = isolatedStorage(t);
  write(a, first, storage, 1);
  const previous = independentKeys(storage).map((key) => [key, storage.getItem(key)]);
  const failing = {
    getItem: storage.getItem.bind(storage),
    setItem() {
      throw new Error("Synthetic quota refusal");
    },
  };
  assert.doesNotThrow(() => write(a, second, failing, 2));
  assert.deepEqual(
    independentKeys(storage).map((key) => [key, storage.getItem(key)]),
    previous,
  );
  assert.deepEqual(read(a, storage), first);
  write(a, second, storage, 3);
  assert.deepEqual(read(a, storage), second);
});

test("blocked reads do not throw and a later writable storage area can persist", (t) => {
  const blocked = {
    getItem() {
      throw new Error("Synthetic blocked storage");
    },
    setItem() {
      throw new Error("Synthetic blocked storage");
    },
  };
  assert.deepEqual(read(a, blocked), base);
  assert.doesNotThrow(() => write(a, first, blocked));
  const storage = isolatedStorage(t);
  write(a, first, storage);
  assert.deepEqual(read(a, storage), first);
});

test("layout validation still clamps ratios and discards unknown pane kinds", (t) => {
  const storage = isolatedStorage(t);
  storage.setItem(
    recordKey(a),
    JSON.stringify({
      version: 2,
      layout: {
        version: 1,
        dock: "other",
        lowerKinds: ["terminal", "unknown", "terminal"],
        lowerRatio: 10,
      },
      usedAt: 1,
    }),
  );
  assert.deepEqual(read(a, storage), { ...base, lowerKinds: ["terminal"], lowerRatio: 0.8 });
});

test("cold renderer modules restore two layouts saved by the actual store commands", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "orvlet-row421-cold-renderers-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const persisted = join(directory, "synthetic-localstorage.json");
  await writeFile(persisted, "{}", { mode: 0o600 });
  const modulePath = resolve("packages/ui/src/lib/sidePaneRegionLayoutStore.ts");
  const source = `
    import { readFile, writeFile } from 'node:fs/promises';
    import { pathToFileURL } from 'node:url';
    import { JSDOM } from 'jsdom';
    const [file, modulePath, windowKey, nextRaw] = process.argv.slice(1);
    const dom = new JSDOM('', { url: 'http://row421.local/?mainWindowKey=' + windowKey.slice(5) });
    const storage = dom.window.localStorage;
    for (const [key, value] of Object.entries(JSON.parse(await readFile(file, 'utf8')))) storage.setItem(key, value);
    Object.defineProperty(globalThis, 'localStorage', { value: storage, configurable: true });
    Object.defineProperty(globalThis, 'location', { value: dom.window.location, configurable: true });
    const { useSidePaneRegionLayoutStore: store } = await import(pathToFileURL(modulePath));
    const pick = ({ dock, direction, lowerKinds, lowerRatio, suggestionOffered }) => ({ dock, direction, lowerKinds, lowerRatio, suggestionOffered });
    const initial = pick(store.getState());
    if (nextRaw) {
      const next = JSON.parse(nextRaw);
      store.getState().setDock(next.dock);
      store.getState().setDirection(next.direction);
      for (const kind of ['browser', 'terminal', 'background-tasks']) store.getState().setKindRegion(kind, next.lowerKinds.includes(kind) ? 'lower' : 'upper');
      store.getState().setLowerRatio(next.lowerRatio);
      if (next.suggestionOffered) store.getState().markSuggestionOffered();
    }
    const saved = Object.fromEntries(Array.from({ length: storage.length }, (_, i) => { const key = storage.key(i); return [key, storage.getItem(key)]; }));
    await writeFile(file, JSON.stringify(saved), { mode: 0o600 });
    console.log(JSON.stringify({ initial, final: pick(store.getState()) }));
    dom.window.close();
  `;
  async function renderer(windowKey: string, layout?: typeof first | typeof second) {
    const { stdout } = await execute(
      process.execPath,
      [
        "--import",
        "tsx",
        "--input-type=module",
        "-e",
        source,
        persisted,
        modulePath,
        windowKey,
        layout ? JSON.stringify(layout) : "",
      ],
      {
        cwd: resolve("."),
        env: { ...process.env, TSX_TSCONFIG_PATH: "packages/ui/tsconfig.json" },
        timeout: 20_000,
      },
    );
    return JSON.parse(stdout.trim()) as { initial: typeof base; final: typeof base };
  }
  assert.deepEqual((await renderer(a, first)).final, first);
  assert.deepEqual((await renderer(b, second)).final, second);
  const beforeRestart = await readFile(persisted, "utf8");
  assert.deepEqual((await renderer(a)).initial, first);
  assert.deepEqual((await renderer(b)).initial, second);
  assert.equal(await readFile(persisted, "utf8"), beforeRestart);
});
