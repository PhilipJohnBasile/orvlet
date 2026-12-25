// New Windows restored after relaunch (specs/desktop-windows.md, "Restore New Windows"): the stored
// entries, what open, move, close and an approved quit do to them, and where they reopen.
// Run with: pnpm exec tsx --test tests/desktop-main-windows.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import type { Rectangle } from "electron";
import {
  MAX_RESTORED_MAIN_WINDOWS,
  appSettingsSchema,
  recoverMainWindowDescriptors,
  type MainWindowDescriptor,
} from "../packages/shared/src/index.ts";
import {
  createMainWindowTracker,
  resolveRestoredMainWindowPlacements,
  type TrackedMainWindow,
} from "../packages/desktop/src/main/desktopMainWindows.ts";

const KEY_A = "5f0c4a52-3b0e-4c3f-9a51-2f6d9a1b7c10";
const KEY_B = "8a1d2c3e-4f50-4a6b-8c7d-9e0f1a2b3c4d";

function fakeWindow(bounds: Rectangle) {
  const listeners = new Map<string, Array<() => void>>();
  let destroyed = false;
  let maximized = false;
  const win: TrackedMainWindow & { emit(event: string): void; bounds: Rectangle; setMaximized(value: boolean): void; destroy(): void } = {
    bounds,
    isDestroyed: () => destroyed,
    getNormalBounds: () => win.bounds,
    isMaximized: () => maximized,
    on(event, listener) {
      listeners.set(event, [...(listeners.get(event) ?? []), listener]);
      return win;
    },
    emit(event) {
      for (const listener of listeners.get(event) ?? []) listener();
    },
    setMaximized(value) {
      maximized = value;
    },
    destroy() {
      destroyed = true;
    },
  };
  return win;
}

test("stored entries are validated one by one; malformed and duplicate ones are dropped", () => {
  const good: MainWindowDescriptor = { windowKey: KEY_A, bounds: { x: 10, y: 20, width: 900, height: 700 }, maximized: false };
  const recovered = recoverMainWindowDescriptors([good, { ...good }, { windowKey: "nope", bounds: good.bounds, maximized: false }, 42]);
  assert.deepEqual(recovered, [good]);
  const many = Array.from({ length: 40 }, (_, index) => ({
    ...good,
    windowKey: `5f0c4a52-3b0e-4c3f-9a51-${String(index).padStart(12, "0")}`,
  }));
  assert.equal(recoverMainWindowDescriptors(many).length, MAX_RESTORED_MAIN_WINDOWS);
  assert.equal(recoverMainWindowDescriptors("garbage").length, 0);
  // The settings schema keeps the other settings when this field is broken.
  const parsed = appSettingsSchema.safeParse({ desktopMainWindows: [good, { broken: true }] });
  assert.ok(parsed.success, "settings with a broken entry still parse");
  assert.deepEqual((parsed.data as { desktopMainWindows?: unknown }).desktopMainWindows, [good]);
});

test("open, move and close update the entries; an approved quit keeps them", async () => {
  const writes: MainWindowDescriptor[][] = [];
  let quitting = false;
  const tracker = createMainWindowTracker({
    initial: [],
    persist: async (descriptors) => {
      writes.push(descriptors);
    },
    isQuitting: () => quitting,
    debounceMs: 5,
  });
  const a = fakeWindow({ x: 100, y: 100, width: 1000, height: 800 });
  tracker.track(a, KEY_A);
  await tracker.flush();
  assert.deepEqual(writes.at(-1), [{ windowKey: KEY_A, bounds: { x: 100, y: 100, width: 1000, height: 800 }, maximized: false }]);

  a.bounds = { x: 300, y: 200, width: 1000, height: 800 };
  a.emit("move");
  await new Promise((resolve) => setTimeout(resolve, 20));
  await tracker.flush();
  assert.equal(writes.at(-1)?.[0]?.bounds.x, 300, "a move is saved after the debounce");

  const b = fakeWindow({ x: 50, y: 50, width: 800, height: 700 });
  tracker.track(b, KEY_B);
  b.setMaximized(true);
  b.emit("maximize");
  await tracker.flush();
  assert.deepEqual(writes.at(-1)?.map((entry) => [entry.windowKey, entry.maximized]), [[KEY_A, false], [KEY_B, true]]);

  b.destroy();
  b.emit("closed");
  await tracker.flush();
  assert.deepEqual(writes.at(-1)?.map((entry) => entry.windowKey), [KEY_A], "an explicit close removes the window");

  quitting = true;
  const before = writes.length;
  a.destroy();
  a.emit("closed");
  await tracker.flush();
  assert.equal(writes.length, before, "closing because the app quits writes nothing");
  assert.deepEqual(tracker.descriptors().map((entry) => entry.windowKey), [KEY_A], "and keeps the entry");
});

test("restored windows reopen with their keys at their saved placement, clamped to a display", () => {
  const workArea = { x: 0, y: 25, width: 1440, height: 875 };
  const placements = resolveRestoredMainWindowPlacements(
    [
      { windowKey: KEY_A, bounds: { x: 200, y: 100, width: 1000, height: 700 }, maximized: false },
      { windowKey: KEY_B, bounds: { x: 9000, y: 9000, width: 1000, height: 700 }, maximized: false },
    ],
    [workArea],
    workArea,
  );
  assert.deepEqual(placements[0], { windowKey: KEY_A, placement: { x: 200, y: 100, width: 1000, height: 700, maximized: false } });
  const off = placements[1]!.placement;
  assert.equal(placements[1]!.windowKey, KEY_B);
  assert.ok(off.x >= workArea.x && off.x + off.width <= workArea.x + workArea.width, "a window from a gone display is brought back");
});
