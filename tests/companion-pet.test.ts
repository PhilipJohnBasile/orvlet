// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test tests/companion-pet.test.ts
// specs/companion-pet-overlay.md: window reports, combining them into a mood, the overlay controller
// with a fake window factory, and the overlay markup.
import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { BrowserWindow, BrowserWindowConstructorOptions } from "electron";
import {
  COMPANION_FAILED_WINDOW_MS,
  buildCompanionReport,
  combineCompanionReports,
  describeCompanion,
  type CompanionReport,
} from "../packages/shared/src/companion-pet.ts";
import { appSettingsSchema } from "../packages/shared/src/validationAppSettings.ts";
import {
  COMPANION_OVERLAY_HEIGHT,
  COMPANION_OVERLAY_WIDTH,
  companionOverlayBounds,
  createCompanionPetOverlay,
} from "../packages/desktop/src/main/companionPetOverlay.ts";
import { CompanionPetOverlay } from "../packages/ui/src/companion/CompanionPetOverlay.tsx";

const NOW = 1_000_000_000;
const task = (id: string, status: "approval" | "question" | "running" | "failed" | "done", at: number, title = id) => ({
  taskId: id,
  workspacePath: "/p",
  title,
  status,
  lastActivityAt: at,
});

test("a window report counts tasks and points at the most urgent recent one", () => {
  const report = buildCompanionReport(
    [
      task("r1", "running", NOW - 10),
      task("r2", "running", NOW - 5),
      task("q", "question", NOW - 100, "Pick a name"),
      task("f-old", "failed", NOW - COMPANION_FAILED_WINDOW_MS - 1),
      task("f", "failed", NOW - 1000),
      task("d", "done", NOW),
    ],
    NOW,
  );
  assert.deepEqual(
    { running: report.running, needsYou: report.needsYou, failed: report.failed },
    { running: 2, needsYou: 1, failed: 1 },
  );
  assert.deepEqual(report.focus, { taskId: "q", workspacePath: "/p", title: "Pick a name", status: "needs-you" });
  const runningOnly = buildCompanionReport([task("r1", "running", NOW - 10), task("r2", "running", NOW - 5)], NOW);
  assert.equal(runningOnly.focus?.taskId, "r2");
  assert.equal(buildCompanionReport([task("x", "running", NOW, "t".repeat(500))], NOW).focus?.title.length, 120);
});

test("reports combine into one mood; needs-you wins and keeps its window", () => {
  const reports = new Map<number, CompanionReport>([
    [1, { running: 2, needsYou: 0, failed: 0, focus: { taskId: "a", workspacePath: "/a", title: "A", status: "running" }, at: NOW }],
    [2, { running: 0, needsYou: 1, failed: 1, focus: { taskId: "b", workspacePath: "/b", title: "B", status: "needs-you" }, at: NOW }],
  ]);
  const combined = combineCompanionReports(reports);
  assert.equal(combined.mood, "waiting");
  assert.equal(combined.focus?.taskId, "b");
  assert.equal(combined.focusWindowId, 2);
  assert.equal(describeCompanion(combined), "Needs you: B");
  reports.delete(2);
  assert.equal(combineCompanionReports(reports).mood, "working");
  assert.equal(describeCompanion(combineCompanionReports(reports)), "2 tasks running");
  assert.equal(combineCompanionReports(new Map([[3, { running: 0, needsYou: 0, failed: 1, at: NOW }]])).mood, "error");
  assert.equal(describeCompanion(combineCompanionReports(new Map())), "All quiet");
});

function fakeWindows() {
  const created: Array<{ options: BrowserWindowConstructorOptions; sent: unknown[]; destroyed: boolean; shown: number; protected: boolean }> = [];
  const createWindow = (options: BrowserWindowConstructorOptions) => {
    const record = { options, sent: [] as unknown[], destroyed: false, shown: 0, protected: false };
    created.push(record);
    const handlers = new Map<string, () => void>();
    const win = {
      setVisibleOnAllWorkspaces: () => undefined,
      setAlwaysOnTop: () => undefined,
      setContentProtection: (value: boolean) => (record.protected = value),
      on: (event: string, handler: () => void) => handlers.set(event, handler),
      isDestroyed: () => record.destroyed,
      destroy: () => {
        record.destroyed = true;
        handlers.get("closed")?.();
      },
      showInactive: () => (record.shown += 1),
      webContents: {
        id: 900 + created.length,
        send: (_channel: string, payload: unknown) => record.sent.push(payload),
        once: (_event: string, handler: () => void) => handler(),
      },
    };
    return win as unknown as BrowserWindow;
  };
  return { created, createWindow };
}

test("the retired overlay controller creates zero windows while preserving state, summary callbacks, and focus routing", async () => {
  const windows = fakeWindows();
  const opened: string[] = [];
  const summaries: string[] = [];
  let shownOrvlet = 0;
  const overlay = createCompanionPetOverlay({
    createWindow: windows.createWindow,
    workArea: () => ({ x: 0, y: 25, width: 1440, height: 875 }),
    loadPage: () => undefined,
    preloadPath: "/preload.js",
    restrictNavigation: () => undefined,
    readCustomImage: async () => null,
    openTask: (focus, windowId) => opened.push(`${focus.taskId}@${windowId}`),
    showOrvlet: () => (shownOrvlet += 1),
    onSummaryChange: (summary) => summaries.push(summary.mood),
    logger: { info: () => undefined, warn: () => undefined },
  });
  assert.deepEqual(
    companionOverlayBounds({ x: 0, y: 25, width: 1440, height: 875 }),
    {
      x: 1440 - COMPANION_OVERLAY_WIDTH - 24,
      y: 25 + 875 - COMPANION_OVERLAY_HEIGHT - 24,
      width: COMPANION_OVERLAY_WIDTH,
      height: COMPANION_OVERLAY_HEIGHT,
    },
  );
  await overlay.applySettings({ enabled: false, pet: "cat" });
  assert.equal(windows.created.length, 0);
  overlay.activate();
  assert.equal(shownOrvlet, 1);

  await overlay.applySettings({ enabled: true });
  assert.equal(windows.created.length, 0, "retired overlay must never allocate an extra BrowserWindow");
  assert.equal(overlay.isOverlay(901), false);
  assert.deepEqual(overlay.state(), { pet: "cat", mood: "idle", label: "All quiet", canOpen: false });

  overlay.report(7, { nonsense: true });
  overlay.report(7, buildCompanionReport([task("t1", "approval", NOW, "Deploy")], NOW));
  assert.deepEqual(overlay.state(), { pet: "cat", mood: "waiting", label: "Needs you: Deploy", canOpen: true });
  assert.equal(summaries.at(-1), "waiting");
  overlay.activate();
  assert.deepEqual(opened, ["t1@7"]);
  overlay.windowClosed(7);
  assert.equal(overlay.state().mood, "idle");
  assert.equal(summaries.at(-1), "idle");

  await overlay.applySettings({ pet: "custom" });
  assert.equal(overlay.state().pet, "orb", "custom pet falls back to the orb without loading an overlay image");

  await overlay.applySettings({ enabled: false });
  assert.equal(windows.created.length, 0);
  assert.equal(overlay.isOverlay(901), false);
  overlay.dispose();
});

test("the overlay page draws each pet and mood and the custom image", () => {
  for (const pet of ["orb", "cat", "robot"] as const) {
    for (const mood of ["idle", "working", "waiting", "error"] as const) {
      const html = renderToStaticMarkup(
        createElement(CompanionPetOverlay, { state: { pet, mood, label: "L", canOpen: mood === "waiting" }, onActivate: () => undefined }),
      );
      assert.match(html, new RegExp(`data-pet="${pet}" data-mood="${mood}"`, "u"));
    }
  }
  const custom = renderToStaticMarkup(
    createElement(CompanionPetOverlay, {
      state: { pet: "custom", mood: "idle", label: "All quiet", canOpen: false, customImage: "data:image/png;base64,AAAA" },
      onActivate: () => undefined,
    }),
  );
  assert.match(custom, /<img src="data:image\/png;base64,AAAA"/u);
  assert.match(custom, /disabled=""/u);
  assert.equal(renderToStaticMarkup(createElement(CompanionPetOverlay, { state: null, onActivate: () => undefined })), "");
});

test("settings: off by default, unknown pet dropped", () => {
  const parsed = appSettingsSchema.parse({ companionPet: "dragon" });
  assert.equal(parsed.companionPetEnabled, false);
  assert.equal(parsed.companionPet, undefined);
});

test("quick chat bubble: the newest recent reply across windows, opened on click", async () => {
  const report = buildCompanionReport(
    [
      { ...task("old", "done", NOW - 40 * 60 * 1000), lastReply: "Too old to show" },
      { ...task("a", "done", NOW - 5000, "Fix login"), lastReply: "  Fixed the redirect.  " },
      { ...task("b", "running", NOW - 9000, "Docs"), lastReply: "Writing docs" },
    ],
    NOW,
  );
  assert.deepEqual(report.reply, { taskId: "a", title: "Fix login", text: "Fixed the redirect.", at: NOW - 5000 });
  const combined = combineCompanionReports(
    new Map<number, CompanionReport>([
      [1, report],
      [2, { running: 0, needsYou: 0, failed: 0, reply: { taskId: "z", title: "Z", text: "newer", at: NOW }, at: NOW }],
    ]),
  );
  assert.equal(combined.reply?.taskId, "z");
  assert.equal(combined.replyWindowId, 2);

  const windows = fakeWindows();
  const opened: string[] = [];
  const overlay = createCompanionPetOverlay({
    createWindow: windows.createWindow,
    workArea: () => ({ x: 0, y: 0, width: 1000, height: 800 }),
    loadPage: () => undefined,
    preloadPath: "/p.js",
    restrictNavigation: () => undefined,
    readCustomImage: async () => null,
    openTask: (focus, windowId) => opened.push(`${focus.taskId}@${windowId}`),
    showOrvlet: () => undefined,
    logger: { info: () => undefined, warn: () => undefined },
  });
  await overlay.applySettings({ enabled: true, pet: "orb" });
  overlay.openReply();
  assert.deepEqual(opened, [], "no reply, nothing to open");
  overlay.report(4, report);
  assert.deepEqual(overlay.state().reply, { title: "Fix login", text: "Fixed the redirect." });
  overlay.openReply();
  assert.deepEqual(opened, ["a@4"]);
  const html = renderToStaticMarkup(createElement(CompanionPetOverlay, { state: overlay.state(), onActivate: () => undefined, onOpenReply: () => undefined }));
  assert.match(html, /data-testid="companion-pet-reply"/u);
  assert.match(html, /Fixed the redirect\./u);
});
