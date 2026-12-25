// Run with: pnpm exec tsx --test tests/macos-widgets.row1665.test.ts
// Row 1665 (specs/macos-widgets.md): the snapshot carries only task ids, short titles, status, host
// and open-task links (nothing while locked), the writer exists only with an app group, writes
// atomically with mode 0600 and skips unchanged content. The Swift side is covered by `swift test`
// in packages/desktop/native/widgets.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parseShortcutUrl } from "../packages/shared/src/shortcuts-spotlight.ts";
import {
  buildWidgetSnapshot,
  isValidWidgetAppGroup,
  widgetOpenTaskLink,
  widgetSnapshotSchema,
} from "../packages/shared/src/widget-snapshot.ts";
import {
  createWidgetSnapshotWriter,
  resolveWidgetAppGroup,
  widgetSnapshotPath,
} from "../packages/desktop/src/main/desktopWidgetSnapshot.ts";

const summary = {
  waiting: [{ taskId: "task-2", title: "Approve deploy" }],
  running: [{ taskId: "task-1", title: "Fix flaky upload test" }],
  unread: [{ taskId: "task-1", title: "Fix flaky upload test" }],
  recent: [
    { taskId: "task-3", title: "Docs" },
    { taskId: "bad id/../", title: "Invalid" },
  ],
};

test("the snapshot lists waiting, running, unread and recent tasks once, with open-task links", () => {
  const snapshot = buildWidgetSnapshot({
    summary,
    locked: false,
    now: new Date("2026-10-20T12:00:00.000Z"),
    limits: [{ provider: "openai", label: "Weekly", remainingPercent: 42, resetsAt: "2026-10-20T14:05:00.000Z" }, { provider: "", label: "bad" }],
  });
  assert.deepEqual(snapshot.tasks.map((task) => [task.taskId, task.status]), [["task-2", "waiting"], ["task-1", "running"], ["task-3", "recent"]]);
  assert.equal(snapshot.limits.length, 1);
  assert.equal(widgetSnapshotSchema.safeParse(snapshot).success, true);
  const link = parseShortcutUrl(snapshot.tasks[0]!.link);
  assert.deepEqual(link && "action" in link ? link.action : link, { kind: "open-task", taskId: "task-2" });
  assert.equal(widgetOpenTaskLink("task-1"), "orvlet://shortcuts/open-task?id=task-1");
  const serialized = JSON.stringify(snapshot);
  assert.doesNotMatch(serialized, /prompt|\/Users\//u);
  const locked = buildWidgetSnapshot({ summary, locked: true, now: new Date() });
  assert.deepEqual(locked.tasks, []);
  assert.equal(locked.locked, true);
});

test("the writer exists only with a valid app group", async (t) => {
  assert.equal(resolveWidgetAppGroup({ env: {} }), null);
  assert.equal(resolveWidgetAppGroup({ env: { ORVLET_WIDGET_APP_GROUP: "not a group" } }), null);
  assert.equal(resolveWidgetAppGroup({ env: { ORVLET_WIDGET_APP_GROUP: "ABCDE12345.dev.orvlet" } }), "ABCDE12345.dev.orvlet");
  const resources = await mkdtemp(join(tmpdir(), "orvlet-widget-res-"));
  t.after(() => rm(resources, { recursive: true, force: true }));
  await writeFile(join(resources, "widget-app-group.txt"), "group.dev.orvlet.preview\n");
  assert.equal(resolveWidgetAppGroup({ env: {}, resourcesPath: resources }), "group.dev.orvlet.preview");
  assert.equal(isValidWidgetAppGroup("group.x"), false);
  assert.equal(
    widgetSnapshotPath("/Users/me", "group.dev.orvlet.preview"),
    "/Users/me/Library/Group Containers/group.dev.orvlet.preview/Library/Application Support/Orvlet/widget-snapshot.json",
  );
});

test("writes are debounced, atomic, private and skipped when unchanged", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "orvlet-widget-home-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const path = widgetSnapshotPath(home, "group.dev.orvlet.preview");
  const timers: Array<() => void> = [];
  const warnings: unknown[] = [];
  let clock = new Date("2026-10-20T12:00:00.000Z");
  const writer = createWidgetSnapshotWriter({
    path,
    logger: { info() {}, warn: (...args: unknown[]) => warnings.push(args) },
    now: () => clock,
    setTimer: (callback) => {
      timers.push(callback);
      return timers.length;
    },
    clearTimer() {},
  });
  writer.update({ summary, locked: false });
  writer.update({ summary, locked: false });
  assert.equal(timers.length, 1, "debounced");
  await writer.flushNow();
  const first = await readFile(path, "utf8");
  assert.equal(JSON.parse(first).tasks.length, 3);
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  clock = new Date("2026-10-20T12:05:00.000Z");
  writer.update({ summary, locked: false });
  await writer.flushNow();
  assert.equal(await readFile(path, "utf8"), first, "unchanged content is not rewritten");
  writer.update({ summary, locked: true });
  await writer.flushNow();
  assert.deepEqual(JSON.parse(await readFile(path, "utf8")).tasks, []);
  assert.deepEqual(warnings, []);
});
