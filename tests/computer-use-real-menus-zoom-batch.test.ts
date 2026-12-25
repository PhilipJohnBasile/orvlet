// Real-helper qualification for app menus, zoom, the window list and batches (specs/computer-use.md,
// "Menus", "Zoom", "Batches"; ledger row 775). Opt-in: ORVLET_TEST_REAL_COMPUTER_USE=1.
//
// Path under test: the real `computer_use_*` tool entries -> a port adapter -> the Host's Computer Use
// bridge -> Main's controller -> the real helper client -> the real built Swift helper
// (`pnpm --dir packages/desktop prepare:computer-use`) -> Accessibility -> a disposable AppKit app
// compiled from tests/fixtures/computer-use-menu-fixture.swift. The fixture reports what AppKit
// itself observes (menu actions, typed text, Return, clicks, window number and frame), so the
// helper's answers are checked against the app, not against the helper.
//
// The test never asks for a permission: it reads the helper's non-prompting `permissions` method and
// skips when Accessibility (and, for zoom, Screen Recording) is not already granted to the process
// that runs it. It captures one window of its own disposable fixture and no display. Not covered: the
// agent -> Host stdio hop and the per-app approval sheet (tests/computer-use-gaps.test.ts).
import assert from "node:assert/strict";
import { execFile, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { access, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { computerUseCommandSchema, type ComputerUseCommand, type ComputerUseExecuteResult } from "../packages/shared/src/index.ts";
import { createComputerUseHelperClient } from "../packages/desktop/src/main/computerUse/computerUseHelperClient.ts";
import { createComputerUseController } from "../packages/desktop/src/main/computerUse/computerUseController.ts";
import { createComputerUseMainBridge } from "../packages/desktop/src/host/computerUseMainBridge.ts";
import { createComputerUseToolEntries } from "../apps/orvlet-cli/packages/core/src/tool/handlers/computer-use.ts";

const root = fileURLToPath(new URL("../", import.meta.url));
const helperPath = process.env.ORVLET_TEST_COMPUTER_USE_HELPER ?? join(root, "packages/desktop/resources/computer-use/orvlet-computer-use");
const enabled = process.platform === "darwin" && process.env.ORVLET_TEST_REAL_COMPUTER_USE === "1";
const FIXTURE_NAME = "OrvletMenuFixture";

interface FixtureEvent {
  event: string;
  pid?: number;
  windowNumber?: number;
  title?: string;
  frame?: { x: number; y: number; width: number; height: number };
  value?: string;
  count?: number;
  x?: number;
  y?: number;
}

interface Fixture {
  child: ChildProcessWithoutNullStreams;
  pid: number;
  ready: FixtureEvent;
  events: FixtureEvent[];
  waitFor(predicate: (event: FixtureEvent) => boolean, label: string, timeoutMs?: number): Promise<FixtureEvent>;
  close(): Promise<void>;
}

async function compileFixture(directory: string): Promise<string> {
  const output = join(directory, FIXTURE_NAME);
  await promisify(execFile)(
    "/usr/bin/swiftc",
    ["-O", "-target", `${process.arch === "arm64" ? "arm64" : "x86_64"}-apple-macos14.0`, join(root, "tests/fixtures/computer-use-menu-fixture.swift"), "-o", output],
    { timeout: 180_000 },
  );
  return output;
}

async function launchFixture(executable: string, args: string[] = []): Promise<Fixture> {
  const child = spawn(executable, args, { stdio: ["pipe", "pipe", "pipe"] });
  const events: FixtureEvent[] = [];
  const waiters = new Set<() => void>();
  createInterface({ input: child.stdout }).on("line", (line) => {
    try {
      events.push(JSON.parse(line) as FixtureEvent);
    } catch {
      return;
    }
    for (const wake of waiters) wake();
  });
  const waitFor: Fixture["waitFor"] = (predicate, label, timeoutMs = 15_000) =>
    new Promise((resolve, reject) => {
      const check = (): boolean => {
        const found = events.find(predicate);
        if (!found) return false;
        waiters.delete(check);
        clearTimeout(timer);
        resolve(found);
        return true;
      };
      const timer = setTimeout(() => {
        waiters.delete(check);
        reject(new Error(`Timed out waiting for the fixture: ${label}; events ${JSON.stringify(events)}`));
      }, timeoutMs);
      waiters.add(check);
      check();
    });
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  const ready = await waitFor((event) => event.event === "ready", "ready");
  return {
    child,
    pid: ready.pid ?? 0,
    ready,
    events,
    waitFor,
    async close() {
      child.stdin.end();
      const timer = setTimeout(() => child.kill("SIGKILL"), 5_000);
      await exited;
      clearTimeout(timer);
    },
  };
}

function wire(hostProcessIds: number[], images = false) {
  const logs: string[] = [];
  const logger = { info: (message: string) => logs.push(message), warn: (message: string) => logs.push(message) };
  const controller = createComputerUseController({
    platform: "darwin",
    darwinMajorVersion: 23,
    helperPath,
    createHelper: (executablePath) => createComputerUseHelperClient({ executablePath, logger }),
    hostProcessIds,
    hostBundleIds: [],
    indicator: { show: () => {}, hide: () => {} },
    onStatusChanged: () => {},
    logger,
    idleHideMs: 50,
  });
  // The Host's bridge, connected to Main's controller the way Main answers it.
  let nextRequest = 0;
  const bridge = createComputerUseMainBridge({
    postToMain: (message) => {
      void controller
        .execute({
          hostKey: "real-menus-test",
          sessionId: message.sessionId,
          ...(message.turnId ? { turnId: message.turnId } : {}),
          ownerWindowId: 1,
          requestId: message.requestId,
          command: message.command,
          interrupt: () => {},
        })
        .then((result) => bridge.handleResult({ requestId: message.requestId, result }));
    },
    stopSession: async () => {},
    logger: { warn: (message) => logs.push(message) },
  });
  const tools = Object.fromEntries(createComputerUseToolEntries({ allowedApps: [] }).map((entry) => [entry.metadata.name, entry]));
  const context = {
    computerUsePort: {
      execute: async (input: { sessionId: string; command: unknown }): Promise<ComputerUseExecuteResult> =>
        bridge.execute({
          requestId: `request-${++nextRequest}`,
          sessionId: input.sessionId,
          workspacePath: root,
          command: input.command as ComputerUseCommand,
        }),
    },
    sessionId: "real-menus-session",
    toolCallId: "tool-call",
    abortSignal: new AbortController().signal,
    model: { properties: { inputFormat: { supportsImage: images } } },
  } as never;
  const call = async (name: string, input: Record<string, unknown>) => {
    const entry = tools[name];
    assert.ok(entry, name);
    const output = (await entry.handler(input, context)) as { text?: string; result?: unknown; errorCode?: number; message?: string };
    // A tool failure reaches the model as `[code] message` (computer-use-entry.ts `failure`).
    const failed = typeof output.errorCode === "number" ? (/^\[([a-z_]+)\]/u.exec(output.message ?? "")?.[1] ?? "unknown") : null;
    return { ...output, failed };
  };
  return {
    controller,
    call,
    logs,
    async dispose() {
      bridge.dispose();
      await controller.dispose();
    },
  };
}


const skip = !enabled && "set ORVLET_TEST_REAL_COMPUTER_USE=1 on macOS";

async function setup(t: import("node:test").TestContext, options: { images: boolean; needScreenRecording?: boolean }) {
  await access(helperPath).catch(() => assert.fail(`Build the helper first: pnpm --dir packages/desktop prepare:computer-use (${helperPath})`));
  const directory = await mkdtemp(join(tmpdir(), "orvlet-menus-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const fixtureExecutable = await compileFixture(directory);
  const harness = wire([process.pid], options.images);
  t.after(harness.dispose);
  const status = await harness.controller.getStatus();
  assert.equal(status.supported, true, JSON.stringify(status));
  if (!status.accessibility || (options.needScreenRecording && !status.screenRecording)) {
    t.skip("Accessibility (or Screen Recording for zoom) is not granted to the process running this test; nothing was requested.");
    return null;
  }
  const fixture = await launchFixture(fixtureExecutable);
  t.after(() => fixture.close());
  return { ...harness, fixture, fixtureExecutable, directory };
}

type MenuItem = { title: string; enabled?: boolean; checked?: boolean; shortcut?: string; hasSubmenu?: boolean };

test("the real helper lists and chooses menu items of a real app", { skip, timeout: 240_000 }, async (t) => {
  const ctx = await setup(t, { images: false });
  if (!ctx) return;
  const { call, fixture, logs } = ctx;

  const top = await call("computer_use_list_menu_items", { app: FIXTURE_NAME });
  assert.equal(top.failed, null, top.message);
  const topTitles = ((top.result as { items?: MenuItem[] }).items ?? []).map((item) => item.title);
  t.diagnostic(`top-level menus: ${JSON.stringify(topTitles)}`);
  assert.ok(topTitles.includes("File") && topTitles.includes("Edit"), JSON.stringify(topTitles));

  const file = await call("computer_use_list_menu_items", { app: FIXTURE_NAME, path: ["File"] });
  assert.equal(file.failed, null, file.message);
  const items = new Map(((file.result as { items?: MenuItem[] }).items ?? []).map((item) => [item.title, item]));
  assert.deepEqual([...items.keys()], ["Fixture Ping", "Fixture Counter", "Fixture Disabled", "Fixture Checked", "Fixture More"]);
  assert.equal(items.get("Fixture Ping")?.enabled, true);
  assert.match(items.get("Fixture Ping")?.shortcut ?? "", /P/iu);
  assert.equal(items.get("Fixture Disabled")?.enabled, false);
  assert.equal(items.get("Fixture Checked")?.checked, true);
  assert.equal(items.get("Fixture More")?.hasSubmenu, true);
  assert.match(file.text ?? "", /Fixture Disabled/u);

  const nested = await call("computer_use_list_menu_items", { app: FIXTURE_NAME, path: ["File", "Fixture More"] });
  assert.equal(nested.failed, null, nested.message);
  assert.deepEqual(((nested.result as { items?: MenuItem[] }).items ?? []).map((item) => item.title), ["Fixture Deep Item"]);

  // Choosing: AppKit's own menu action fires; titles match case-insensitively.
  const ping = await call("computer_use_select_menu_item", { app: FIXTURE_NAME, path: ["file", "fixture ping"] });
  assert.equal(ping.failed, null, ping.message);
  assert.match(ping.text ?? "", /Chose /u);
  const pinged = await fixture.waitFor((event) => event.event === "menu" && event.title === "Fixture Ping", "AppKit menu action Fixture Ping");
  assert.equal(pinged.count, 1);

  const deep = await call("computer_use_select_menu_item", { app: FIXTURE_NAME, path: ["File", "Fixture More", "Fixture Deep Item"] });
  assert.equal(deep.failed, null, deep.message);
  const deepEvent = await fixture.waitFor((event) => event.event === "menu" && event.title === "Fixture Deep Item", "AppKit submenu action");
  assert.equal(deepEvent.count, 2);

  // Refusals: a disabled item and a missing item fail without firing any action.
  const disabled = await call("computer_use_select_menu_item", { app: FIXTURE_NAME, path: ["File", "Fixture Disabled"] });
  assert.equal(disabled.failed, "menu_item_disabled", JSON.stringify(disabled));
  const missing = await call("computer_use_select_menu_item", { app: FIXTURE_NAME, path: ["File", "No Such Item"] });
  assert.equal(missing.failed, "menu_item_not_found", JSON.stringify(missing));
  assert.match(missing.message ?? "", /Fixture Ping/u, "the error names the titles that exist at that level");
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.deepEqual(
    fixture.events.filter((event) => event.event === "menu").map((event) => event.title),
    ["Fixture Ping", "Fixture Deep Item"],
    "no action fired for the refused items",
  );
  assert.ok(!logs.some((line) => /token|password/iu.test(line)));
});

test("the real helper lists the window of a real app with its AppKit window number and frame", { skip, timeout: 240_000 }, async (t) => {
  const ctx = await setup(t, { images: false });
  if (!ctx) return;
  const { call, fixture } = ctx;
  const listed = await call("computer_use_list_apps", {});
  assert.equal(listed.failed, null, listed.message);
  type Win = { windowId: number; title?: string; frame: { x: number; y: number; width: number; height: number }; onScreen?: boolean };
  const apps = (listed.result as { apps?: Array<{ name: string; pid: number; windows?: Win[] }> }).apps ?? [];
  const app = apps.find((entry) => entry.pid === fixture.pid);
  assert.ok(app, `fixture pid ${fixture.pid} among ${apps.map((entry) => entry.name).join(", ")}`);
  assert.equal(app.name, FIXTURE_NAME);
  // AppKit also keeps an off-screen helper window for the menu bar; only one window is on screen.
  const visible = (app.windows ?? []).filter((entry) => entry.onScreen === true);
  assert.equal(visible.length, 1, JSON.stringify(app.windows));
  const window = visible[0]!;
  assert.ok((app.windows ?? []).some((entry) => entry.windowId === fixture.ready.windowNumber));
  assert.equal(window.windowId, fixture.ready.windowNumber, "the helper's window id is AppKit's window number");
  assert.equal(window.title, fixture.ready.title);
  assert.equal(window.onScreen, true);
  const expected = fixture.ready.frame!;
  for (const key of ["x", "y", "width", "height"] as const) {
    assert.ok(Math.abs(window.frame[key] - expected[key]) <= 1, `frame.${key}: helper ${window.frame[key]} vs AppKit ${expected[key]}`);
  }
  assert.match(listed.text ?? "", /Orvlet menu fixture/u);
});

test("the real helper zooms into a region of a real window at native resolution", { skip, timeout: 240_000 }, async (t) => {
  const ctx = await setup(t, { images: true, needScreenRecording: true });
  if (!ctx) return;
  const { call, fixture, fixtureExecutable, directory } = ctx;
  const state = await call("computer_use_get_app_state", { app: FIXTURE_NAME });
  assert.equal(state.failed, null, state.message);
  const stateResult = state.result as { windowWidth?: number; windowHeight?: number };
  // Window coordinates are screenshot pixels with the origin at the window's top-left: the 480 x 352
  // point window is 960 x 704 on a 2x display.
  const scale = (stateResult.windowWidth ?? 0) / 480;
  assert.ok(scale >= 1, `window ${stateResult.windowWidth}x${stateResult.windowHeight}`);
  t.diagnostic(`window ${stateResult.windowWidth}x${stateResult.windowHeight} scale ${scale}`);

  const mean = async (name: string, data: string, mimeType: string) => {
    const file = join(directory, `${name}.${mimeType.includes("png") ? "png" : "jpg"}`);
    await writeFile(file, Buffer.from(data, "base64"));
    const { stdout } = await promisify(execFile)(fixtureExecutable, ["--mean-color", file], { timeout: 30_000 });
    return JSON.parse(stdout) as { width: number; height: number; red: number; green: number; blue: number };
  };
  const zoomed = async (region: { x: number; y: number; width: number; height: number }) => {
    const output = (await call("computer_use_zoom", { app: FIXTURE_NAME, ...region })) as { failed: string | null; message?: string; text?: string; screenshot?: { data: string; mimeType: string; width: number; height: number } };
    assert.equal(output.failed, null, output.message);
    assert.ok(output.screenshot, "the zoom returned an image");
    assert.match(output.text ?? "", /not click coordinates/u);
    return output as typeof output & { screenshot: NonNullable<typeof output.screenshot> };
  };
  // The window is 480 points wide; its left half (content) is pure red, its right half pure blue.
  // Regions are in window pixels (points x scale), below the title bar (32 points).
  const px = (points: number) => Math.round(points * scale);
  const left = await zoomed({ x: px(20), y: px(120), width: px(60), height: px(30) });
  const leftMean = await mean("left", left.screenshot.data, left.screenshot.mimeType);
  const right = await zoomed({ x: px(360), y: px(120), width: px(60), height: px(30) });
  const rightMean = await mean("right", right.screenshot.data, right.screenshot.mimeType);
  t.diagnostic(`left ${JSON.stringify(leftMean)} right ${JSON.stringify(rightMean)}`);
  assert.ok(leftMean.red > 0.8 && leftMean.blue < 0.2, `left region should be red: ${JSON.stringify(leftMean)}`);
  assert.ok(rightMean.blue > 0.8 && rightMean.red < 0.2, `right region should be blue: ${JSON.stringify(rightMean)}`);
  // Native (Retina) resolution: at least the region's size in points, in the region's 2:1 aspect.
  assert.ok(left.screenshot.width >= px(60) && left.screenshot.height >= px(30), `${left.screenshot.width}x${left.screenshot.height}`);
  assert.ok(Math.abs(left.screenshot.width / left.screenshot.height - 2) < 0.1);
  assert.equal(left.screenshot.width, leftMean.width, "the reported size is the image's real size");

  // A region spanning both halves is split down the middle of the 480-point window.
  const both = await zoomed({ x: px(210), y: px(120), width: px(60), height: px(30) });
  const bothMean = await mean("both", both.screenshot.data, both.screenshot.mimeType);
  assert.ok(bothMean.red > 0.3 && bothMean.blue > 0.3, `a straddling region has both colours: ${JSON.stringify(bothMean)}`);

  // maxImageEdge caps the longest edge; an empty region is refused.
  const capped = (await call("computer_use_zoom", { app: FIXTURE_NAME, x: 0, y: 0, width: px(480), height: px(300) })) as { screenshot?: { width: number; height: number } };
  assert.ok(capped.screenshot && Math.max(capped.screenshot.width, capped.screenshot.height) <= 1280);
  const empty = await call("computer_use_zoom", { app: FIXTURE_NAME, x: px(5000), y: px(5000), width: 20, height: 20 });
  assert.notEqual(empty.failed, null, "a region outside the window is refused");
  assert.equal(fixture.events.some((event) => event.event === "click"), false, "zoom never sent input");
});

test("the real helper runs a batch in order, stops at the first failure and caps a batch at 20 actions", { skip, timeout: 300_000 }, async (t) => {
  const ctx = await setup(t, { images: false });
  if (!ctx) return;
  const { call, fixture } = ctx;
  const state = await call("computer_use_get_app_state", { app: FIXTURE_NAME });
  assert.equal(state.failed, null, state.message);
  const elements = (state.result as { elements?: Array<{ role: string; frame?: { x: number; y: number; width: number; height: number } }> }).elements ?? [];
  const field = elements.find((element) => element.role === "AXTextField");
  assert.ok(field?.frame, `a text field in ${JSON.stringify(elements.map((element) => element.role))}`);
  const stateWindowWidth = (state.result as { windowWidth?: number }).windowWidth ?? 960;
  const fx = Math.round(field.frame.x + field.frame.width / 2);
  const fy = Math.round(field.frame.y + field.frame.height / 2);

  // Mixed batch: click the field, type, press Return, choose a menu item, click content.
  const batch = await call("computer_use_batch", {
    app: FIXTURE_NAME,
    actions: [
      { action: "click", x: fx, y: fy },
      { action: "type_text", text: "batch" },
      { action: "press_key", key: "return" },
      { action: "select_menu_item", path: ["File", "Fixture Counter"] },
      { action: "wait", seconds: 0.2 },
      { action: "click", x: Math.round(stateWindowWidth * 0.8), y: Math.round(stateWindowWidth * 0.4) },
    ],
  });
  assert.equal(batch.failed, null, batch.message);
  assert.match(batch.text ?? "", /all 6 actions done/u);
  assert.equal((batch.result as { completed?: number }).completed, 6);
  const typed = await fixture.waitFor((event) => event.event === "text" && event.value === "batch", "AppKit field text");
  assert.equal(typed.value, "batch");
  await fixture.waitFor((event) => event.event === "return" && event.value === "batch", "AppKit Return in the field");
  await fixture.waitFor((event) => event.event === "menu" && event.title === "Fixture Counter", "AppKit menu action from the batch");
  const clicked = await fixture.waitFor((event) => event.event === "click", "AppKit click in window content");
  assert.ok((clicked.x ?? 0) > 240 && (clicked.x ?? 0) < 480, `click x ${clicked.x}`);
  // Order: text, then Return, then menu, then click.
  const order = fixture.events.map((event) => event.event).filter((name) => name !== "ready");
  assert.deepEqual([...new Set(order)], ["text", "return", "menu", "click"]);

  // A batch of exactly 20 actions runs completely (10 menu actions interleaved with waits).
  const menuBefore = fixture.events.filter((event) => event.event === "menu").length;
  const twenty = Array.from({ length: 20 }, (_, index) =>
    index % 2 === 0 ? { action: "select_menu_item", path: ["File", "Fixture Counter"] } : { action: "wait", seconds: 0 },
  );
  const full = await call("computer_use_batch", { app: FIXTURE_NAME, actions: twenty });
  assert.equal(full.failed, null, full.message);
  assert.equal((full.result as { completed?: number }).completed, 20);
  await fixture.waitFor((event) => event.event === "menu" && (event.count ?? 0) === menuBefore + 10, "ten AppKit menu actions from a 20-action batch");

  // The third action fails: the first two ran, the rest did not.
  const mark = fixture.events.filter((event) => event.event === "menu").length;
  const failing = await call("computer_use_batch", {
    app: FIXTURE_NAME,
    actions: [
      { action: "select_menu_item", path: ["File", "Fixture Counter"] },
      { action: "select_menu_item", path: ["File", "Fixture Ping"] },
      { action: "select_menu_item", path: ["File", "Fixture Disabled"] },
      { action: "select_menu_item", path: ["File", "Fixture Counter"] },
    ],
  });
  assert.notEqual(failing.failed, null, "a batch with a failing action reports an error");
  assert.match(failing.message ?? "", /stopped after 2 of 4 actions/u);
  assert.match(failing.message ?? "", /3\. choose File > Fixture Disabled: failed \[menu_item_disabled\]/u);
  assert.match(failing.message ?? "", /remaining 1 action\(s\) did not run/u);
  await new Promise((resolve) => setTimeout(resolve, 600));
  const menus = fixture.events.filter((event) => event.event === "menu");
  assert.deepEqual(menus.slice(mark).map((event) => event.title), ["Fixture Counter", "Fixture Ping"], "the fourth action never ran");

  // The schema refuses 21 actions before anything reaches the helper.
  const tooMany = computerUseCommandSchema.safeParse({
    method: "batch",
    app: FIXTURE_NAME,
    actions: Array.from({ length: 21 }, () => ({ method: "wait", seconds: 0 })),
  });
  assert.equal(tooMany.success, false);
});
