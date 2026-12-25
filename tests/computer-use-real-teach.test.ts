// Real-helper qualification of teach mode (specs/computer-use.md, "Teach mode"; specs/teach-mode-walkthrough.md).
// Opt-in: ORVLET_TEST_REAL_COMPUTER_USE=1. Path under test: the real `computer_use_*` tool entries
// -> a port adapter -> the Host's Computer Use bridge -> Main's real controller -> the real helper
// client -> the built Swift helper -> Accessibility -> a disposable AppKit window compiled from
// tests/fixtures/computer-use-teach-fixture.swift. The fixture reports its own control frame and
// state from AppKit, so the helper's answers are checked against the app, not against itself.
// The Main overlay window itself is a recording stand-in here (the Electron overlay is covered by
// scripts/verify-computer-use-teach-real-app.mjs).
//
// The test never asks for a permission: it reads the helper's non-prompting status first and skips
// when Accessibility is not already granted. It touches no other app and never sends input to the
// fixture; the "user" step is a line on the fixture's stdin.
import assert from "node:assert/strict";
import { execFile, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { access, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { ComputerUseCommand, ComputerUseExecuteResult } from "../packages/shared/src/index.ts";
import { createComputerUseHelperClient } from "../packages/desktop/src/main/computerUse/computerUseHelperClient.ts";
import { createComputerUseController } from "../packages/desktop/src/main/computerUse/computerUseController.ts";
import { createComputerUseMainBridge } from "../packages/desktop/src/host/computerUseMainBridge.ts";
import { createComputerUseToolEntries } from "../apps/orvlet-cli/packages/core/src/tool/handlers/computer-use.ts";

const root = fileURLToPath(new URL("../", import.meta.url));
const helperPath = process.env.ORVLET_TEST_COMPUTER_USE_HELPER ?? join(root, "packages/desktop/resources/computer-use/orvlet-computer-use");
const enabled = process.platform === "darwin" && process.env.ORVLET_TEST_REAL_COMPUTER_USE === "1";
const FIXTURE_NAME = "computer-use-teach-fixture";

interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface FixtureEvent {
  event: string;
  pid: number;
  box?: Rect;
  window?: Rect;
  on?: boolean;
  presses?: number;
}

interface Fixture {
  child: ChildProcessWithoutNullStreams;
  pid: number;
  events: FixtureEvent[];
  waitFor(predicate: (event: FixtureEvent) => boolean, label: string, timeoutMs?: number): Promise<FixtureEvent>;
  close(): Promise<void>;
}

async function compileFixture(directory: string): Promise<string> {
  const output = join(directory, FIXTURE_NAME);
  await promisify(execFile)(
    "/usr/bin/swiftc",
    ["-O", "-target", `${process.arch === "arm64" ? "arm64" : "x86_64"}-apple-macos14.0`, join(root, "tests/fixtures/computer-use-teach-fixture.swift"), "-o", output],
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
    pid: ready.pid,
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

function wire(hostProcessIds: number[]) {
  const logs: string[] = [];
  const overlay = { shown: [] as Array<{ rect: { x: number; y: number; width: number; height: number }; text: string; seconds: number }>, hidden: 0 };
  const logger = { info: (message: string) => logs.push(message), warn: (message: string) => logs.push(message) };
  const controller = createComputerUseController({
    platform: "darwin",
    darwinMajorVersion: 23,
    helperPath,
    createHelper: (executablePath) => createComputerUseHelperClient({ executablePath, logger }),
    hostProcessIds,
    hostBundleIds: [],
    indicator: { show: () => {}, hide: () => {} },
    teachOverlay: { show: (highlight) => overlay.shown.push(highlight as never), hide: () => void (overlay.hidden += 1) },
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
          hostKey: "real-teach-test",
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
    sessionId: "real-teach-session",
    toolCallId: "tool-call",
    abortSignal: new AbortController().signal,
    model: { properties: { inputFormat: { supportsImage: false } } },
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
    overlay,
    call,
    logs,
    async dispose() {
      bridge.dispose();
      await controller.dispose();
    },
  };
}


const near = (actual: Rect, expected: Rect, tolerance = 3) =>
  Math.abs(actual.x - expected.x) <= tolerance &&
  Math.abs(actual.y - expected.y) <= tolerance &&
  Math.abs(actual.width - expected.width) <= tolerance &&
  Math.abs(actual.height - expected.height) <= tolerance;

test("teach mode against a real window: outline lands on the real control, nothing is clicked, the step is confirmed from app state", { skip: !enabled && "set ORVLET_TEST_REAL_COMPUTER_USE=1 on macOS", timeout: 240_000 }, async (t) => {
  await access(helperPath).catch(() => assert.fail(`Build the helper first: pnpm --dir packages/desktop prepare:computer-use (${helperPath})`));
  const directory = await mkdtemp(join(tmpdir(), "orvlet-teach-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const fixtureExecutable = await compileFixture(directory);

  const { controller, overlay, call, dispose, logs } = wire([process.pid]);
  t.after(dispose);
  const status = await controller.getStatus();
  assert.equal(status.supported, true, JSON.stringify(status));
  if (!status.accessibility) {
    t.skip("Accessibility is not granted to the process running this test; nothing was requested.");
    return;
  }
  const fixture = await launchFixture(fixtureExecutable);
  t.after(() => fixture.close());
  const ready = fixture.events.find((event) => event.event === "ready")!;
  const box = ready.box!;
  const windowFrame = ready.window!;
  assert.equal(ready.on, false);

  // Step 1: read the app, find the control the user should use.
  const state = await call("computer_use_get_app_state", { app: FIXTURE_NAME });
  assert.equal(state.failed, null, state.message);
  const elements = (state.result as { elements?: Array<{ index: number; role: string; title?: string; value?: string; frame?: Rect }> }).elements ?? [];
  const checkbox = elements.find((element) => element.role === "AXCheckBox" && element.title === "Make text bold");
  assert.ok(checkbox, `check box not found in ${JSON.stringify(elements.map((e) => [e.index, e.role, e.title]))}`);
  assert.equal(String(checkbox.value ?? "0"), "0", "unchecked before the step");

  // Step 2: highlight by element index. The region is the real control's frame in global points.
  const mark = overlay.shown.length;
  const shown = await call("computer_use_highlight", { app: FIXTURE_NAME, element_index: checkbox.index, text: "Turn on Make text bold" });
  assert.equal(shown.failed, null, shown.message);
  assert.match(shown.text ?? "", /Nothing was clicked/u);
  // What was outlined, read live from AppKit: the model can check it against its note.
  assert.match(shown.text ?? "", new RegExp(`Outlined element ${checkbox.index}: AXCheckBox "Make text bold"\\.`, "u"), shown.text);
  assert.deepEqual((shown.result as { element?: unknown }).element, { role: "AXCheckBox", label: "Make text bold" });
  assert.equal(overlay.shown.length, mark + 1);
  const outlined = overlay.shown[mark]!;
  assert.equal(outlined.text, "Turn on Make text bold");
  assert.equal(outlined.seconds, 60, "default duration");
  assert.ok(near(outlined.rect, box), `outline ${JSON.stringify(outlined.rect)} vs AppKit control ${JSON.stringify(box)}`);

  // Window coordinates (no element) map to the same global region through the window mapping.
  const windowMark = overlay.shown.length;
  const byWindow = await call("computer_use_highlight", {
    app: FIXTURE_NAME,
    x: box.x - windowFrame.x,
    y: box.y - windowFrame.y,
    width: box.width,
    height: box.height,
    text: "Same control by window coordinates",
    seconds: 10,
  });
  assert.equal(byWindow.failed, null, byWindow.message);
  const windowOutline = overlay.shown[windowMark]!;
  assert.equal(windowOutline.seconds, 10);
  t.diagnostic(`window-coordinate outline ${JSON.stringify(windowOutline.rect)} control ${JSON.stringify(box)}`);
  assert.ok(near(windowOutline.rect, box), `window-coordinate outline ${JSON.stringify(windowOutline.rect)} vs AppKit control ${JSON.stringify(box)}`);

  // Highlighting never presses: wait for the user, nothing changed yet.
  await call("computer_use_wait", { seconds: 1 });
  assert.equal(fixture.events.some((event) => event.event === "changed"), false, "highlight sent no input");
  const unchanged = await call("computer_use_get_app_state", { app: FIXTURE_NAME });
  const stillOff = ((unchanged.result as { elements?: Array<{ role: string; title?: string; value?: string }> }).elements ?? []).find((e) => e.role === "AXCheckBox");
  assert.equal(String(stillOff?.value ?? "0"), "0", "incomplete step stays visible as incomplete");

  // The user does the step (the fixture presses its own control); app state confirms it.
  fixture.child.stdin.write("toggle\n");
  const changed = await fixture.waitFor((event) => event.event === "changed", "user toggled the control");
  assert.equal(changed.on, true);
  assert.equal(changed.presses, 1);
  const confirmed = await call("computer_use_get_app_state", { app: FIXTURE_NAME });
  const nowOn = ((confirmed.result as { elements?: Array<{ role: string; title?: string; value?: string }> }).elements ?? []).find((e) => e.role === "AXCheckBox");
  assert.equal(String(nowOn?.value), "1", "app state confirms the step");

  // Clear and Stop hide the overlay.
  const hiddenBefore = overlay.hidden;
  const cleared = await call("computer_use_highlight", { app: FIXTURE_NAME, text: "", clear: true });
  assert.equal(cleared.failed, null, cleared.message);
  assert.equal(overlay.hidden, hiddenBefore + 1);
  await call("computer_use_highlight", { app: FIXTURE_NAME, element_index: checkbox.index, text: "Again" });
  const beforeStop = overlay.hidden;
  await controller.stop();
  assert.ok(overlay.hidden > beforeStop, "Stop hides the outline");
  assert.equal(fixture.events.filter((event) => event.event === "changed").length, 1, "exactly the one user press");
  assert.ok(!logs.some((line) => /token|password/iu.test(line)));
});

test("teach mode after the window moved: window coordinates follow the window, the model is told, a closed window is refused", { skip: !enabled && "set ORVLET_TEST_REAL_COMPUTER_USE=1 on macOS", timeout: 240_000 }, async (t) => {
  await access(helperPath).catch(() => assert.fail(`Build the helper first: ${helperPath}`));
  const directory = await mkdtemp(join(tmpdir(), "orvlet-teach-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const fixtureExecutable = await compileFixture(directory);
  const { controller, overlay, call, dispose } = wire([process.pid]);
  t.after(dispose);
  if (!(await controller.getStatus()).accessibility) {
    t.skip("Accessibility is not granted to the process running this test; nothing was requested.");
    return;
  }
  const fixture = await launchFixture(fixtureExecutable);
  t.after(() => fixture.close());
  const ready = fixture.events.find((event) => event.event === "ready")!;
  const box = ready.box!;
  const windowFrame = ready.window!;
  const state = await call("computer_use_get_app_state", { app: FIXTURE_NAME });
  assert.equal(state.failed, null, state.message);
  const checkbox = ((state.result as { elements?: Array<{ index: number; role: string; title?: string }> }).elements ?? []).find((element) => element.role === "AXCheckBox");
  assert.ok(checkbox);
  const inWindow = { x: box.x - windowFrame.x, y: box.y - windowFrame.y, width: box.width, height: box.height };

  // Before any move: the coordinates land on the control and nothing is flagged.
  const before = await call("computer_use_highlight", { app: FIXTURE_NAME, ...inWindow, text: "Here", seconds: 5 });
  assert.equal(before.failed, null, before.message);
  assert.ok(near(overlay.shown.at(-1)!.rect, box));
  assert.equal((before.result as { windowMoved?: boolean }).windowMoved, undefined);
  assert.doesNotMatch(before.text ?? "", /window moved/u);

  // The person moves the window; the model highlights again with the same window coordinates and
  // no new get_app_state (the verifier's probe: the outline used to stay at the old place).
  fixture.child.stdin.write("move 150 90\n");
  const moved = await fixture.waitFor((event) => event.event === "moved", "window moved");
  const movedBox = moved.box!;
  assert.ok(Math.abs(movedBox.x - box.x - 150) <= 1 && Math.abs(movedBox.y - box.y - 90) <= 1, JSON.stringify({ box, movedBox }));
  // Accessibility reports a window move a moment after AppKit does; retry briefly, never re-reading state.
  let followed: Awaited<ReturnType<typeof call>> | undefined;
  let attempts = 0;
  for (const started = Date.now(); Date.now() - started < 6_000; attempts += 1) {
    followed = await call("computer_use_highlight", { app: FIXTURE_NAME, ...inWindow, text: "Here", seconds: 5 });
    assert.equal(followed.failed, null, followed.message);
    if (near(overlay.shown.at(-1)!.rect, movedBox)) break;
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  const followedRect = overlay.shown.at(-1)!.rect;
  t.diagnostic(`after move: outline ${JSON.stringify(followedRect)} control ${JSON.stringify(movedBox)} old ${JSON.stringify(box)} attempts ${attempts + 1}`);
  assert.ok(near(followedRect, movedBox), `outline ${JSON.stringify(followedRect)} follows the moved control ${JSON.stringify(movedBox)}, not the old place ${JSON.stringify(box)}`);
  assert.equal((followed!.result as { windowMoved?: boolean }).windowMoved, true);
  assert.match(followed!.text ?? "", /The window moved since your last computer_use_get_app_state/u);

  // By element index the live frame was always used.
  await call("computer_use_highlight", { app: FIXTURE_NAME, element_index: checkbox.index, text: "Here", seconds: 5 });
  assert.ok(near(overlay.shown.at(-1)!.rect, movedBox));

  // A fresh state resets the mapping: the same coordinates now land without a flag.
  const fresh = await call("computer_use_get_app_state", { app: FIXTURE_NAME });
  assert.equal(fresh.failed, null, fresh.message);
  const after = await call("computer_use_highlight", { app: FIXTURE_NAME, ...inWindow, text: "Here", seconds: 5 });
  assert.ok(near(overlay.shown.at(-1)!.rect, movedBox));
  assert.equal((after.result as { windowMoved?: boolean }).windowMoved, undefined);

  // The window closes: the coordinates refer to nothing, so nothing is drawn.
  const drawn = overlay.shown.length;
  fixture.child.stdin.write("close\n");
  await fixture.waitFor((event) => event.event === "closed", "window closed");
  await new Promise((resolve) => setTimeout(resolve, 500));
  const gone = await call("computer_use_highlight", { app: FIXTURE_NAME, ...inWindow, text: "Here", seconds: 5 });
  assert.equal(gone.failed, "stale_element", JSON.stringify(gone));
  assert.equal(overlay.shown.length, drawn, "no outline for a closed window");
  assert.equal(fixture.events.filter((event) => event.event === "changed").length, 0, "no input reached the control");
});

test("teach mode refuses Orvlet's own process before drawing anything", { skip: !enabled && "set ORVLET_TEST_REAL_COMPUTER_USE=1 on macOS", timeout: 240_000 }, async (t) => {
  await access(helperPath).catch(() => assert.fail(`Build the helper first: ${helperPath}`));
  const directory = await mkdtemp(join(tmpdir(), "orvlet-teach-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const fixtureExecutable = await compileFixture(directory);
  const plain = wire([process.pid]);
  t.after(plain.dispose);
  if (!(await plain.controller.getStatus()).accessibility) {
    t.skip("Accessibility is not granted to the process running this test; nothing was requested.");
    return;
  }
  const fixture = await launchFixture(fixtureExecutable);
  t.after(() => fixture.close());
  const own = wire([fixture.pid]);
  t.after(own.dispose);
  const refused = await own.call("computer_use_highlight", { app: FIXTURE_NAME, x: 10, y: 10, width: 50, height: 20, text: "x" });
  assert.equal(refused.failed, "app_forbidden", JSON.stringify(refused));
  assert.equal(own.overlay.shown.length, 0);
});
