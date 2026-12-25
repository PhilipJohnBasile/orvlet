// Real-helper qualification for full-screen control and displays (specs/computer-use.md, "Full
// screen"; specs/multi-display-fullscreen.md). Opt-in: ORVLET_TEST_REAL_COMPUTER_USE=1.
//
// Path under test: the real `computer_use_*` tool entries -> a port adapter -> the Host's
// Computer Use bridge -> Main's controller -> the real helper client -> the real built Swift helper
// (packages/desktop/resources/computer-use/orvlet-computer-use, `pnpm --dir packages/desktop
// prepare:computer-use`) -> Accessibility -> a disposable AppKit window compiled from
// tests/fixtures/computer-use-full-screen-fixture.swift. The fixture reports its own full-screen
// state from AppKit, so the helper's answer is checked against the app, not against itself.
//
// The test never asks for a permission: it reads the helper's non-prompting `permissions` method
// first and skips when Accessibility is not already granted to the process that runs it. It touches
// no other app. Not covered here: the agent -> Host stdio hop and the approval sheet (see
// tests/computer-use-gaps.test.ts for the per-app approval and Main routing).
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
const FIXTURE_NAME = "OrvletFullScreenFixture";

interface FixtureEvent {
  event: string;
  pid: number;
  fullScreen: boolean;
  width: number;
  height: number;
  displayId: number;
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
    ["-O", "-target", `${process.arch === "arm64" ? "arm64" : "x86_64"}-apple-macos14.0`, join(root, "tests/fixtures/computer-use-full-screen-fixture.swift"), "-o", output],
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
          hostKey: "real-full-screen-test",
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
    sessionId: "real-full-screen-session",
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
    call,
    logs,
    async dispose() {
      bridge.dispose();
      await controller.dispose();
    },
  };
}

test("the real helper enters and leaves full screen for a real window and lists displays", { skip: !enabled && "set ORVLET_TEST_REAL_COMPUTER_USE=1 on macOS", timeout: 240_000 }, async (t) => {
  await access(helperPath).catch(() => assert.fail(`Build the helper first: pnpm --dir packages/desktop prepare:computer-use (${helperPath})`));
  const directory = await mkdtemp(join(tmpdir(), "orvlet-full-screen-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const fixtureExecutable = await compileFixture(directory);

  const { controller, call, dispose, logs } = wire([process.pid]);
  t.after(dispose);
  const status = await controller.getStatus();
  assert.equal(status.supported, true, JSON.stringify(status));
  if (!status.accessibility) {
    t.skip("Accessibility is not granted to the process running this test; nothing was requested.");
    return;
  }

  const fixture = await launchFixture(fixtureExecutable);
  t.after(() => fixture.close());
  assert.equal(fixture.events[0]?.fullScreen, false);

  // Displays: the real list. The window starts on the main display.
  const displays = await call("computer_use_list_displays", {});
  assert.equal(displays.failed, null, displays.message);
  const list = (displays.result as { displays?: Array<{ displayId: number; main?: boolean }> }).displays ?? [];
  assert.ok(list.length >= 1, displays.text);
  const main = list.find((display) => display.main) ?? list[0]!;
  const other = list.find((display) => display.displayId !== main.displayId);
  t.diagnostic(`displays=${list.length} main=${main.displayId} other=${other?.displayId ?? "none"}`);
  assert.equal(fixture.events[0]?.displayId, main.displayId, "the fixture opens on the main display");

  // With a second display: move the window there (AppKit reports the new screen), and run the
  // full-screen round trip on that display. With one display the round trip runs on the main one.
  const target = other ?? main;
  if (other) {
    const moved = await call("computer_use_move_to_display", { app: FIXTURE_NAME, display_id: other.displayId });
    assert.equal(moved.failed, null, moved.message);
    assert.equal((moved.result as { displayId?: number }).displayId, other.displayId);
    const arrived = await fixture.waitFor((event) => event.event === "didMove" && event.displayId === other.displayId, "AppKit window on the second display");
    assert.equal(arrived.fullScreen, false);
  }

  // Enter full screen: the helper reports what Accessibility observed, and AppKit agrees.
  const entered = await call("computer_use_set_full_screen", { app: FIXTURE_NAME, full_screen: true });
  assert.equal(entered.failed, null, entered.message);
  assert.match(entered.text ?? "", /is now in full screen/u);
  assert.deepEqual(
    { performed: (entered.result as { performed?: string }).performed, fullScreen: (entered.result as { fullScreen?: boolean }).fullScreen },
    { performed: "set_full_screen", fullScreen: true },
  );
  const didEnter = await fixture.waitFor((event) => event.event === "didEnterFullScreen", "AppKit didEnterFullScreen");
  assert.equal(didEnter.fullScreen, true);
  assert.equal(didEnter.displayId, target.displayId, "full screen on the display the window is on");
  const enteredFrame = (entered.result as { frame?: { width: number; height: number } }).frame;
  assert.ok(enteredFrame && enteredFrame.width > 480 && enteredFrame.height > 320, `full-screen frame ${JSON.stringify(enteredFrame)}`);

  // Asking again changes nothing.
  const again = await call("computer_use_set_full_screen", { app: FIXTURE_NAME, full_screen: true });
  assert.match(again.text ?? "", /was already in full screen/u);
  assert.equal((again.result as { performed?: string }).performed, "none");

  // Leave full screen.
  const left = await call("computer_use_set_full_screen", { app: FIXTURE_NAME, full_screen: false });
  assert.equal(left.failed, null, left.message);
  assert.match(left.text ?? "", /is now not in full screen/u);
  assert.equal((left.result as { performed?: string }).performed, "set_full_screen");
  const didExit = await fixture.waitFor((event) => event.event === "didExitFullScreen", "AppKit didExitFullScreen");
  assert.equal(didExit.fullScreen, false);
  const leftFrame = (left.result as { frame?: { width: number; height: number } }).frame;
  // Back to the original window: 480 points wide, 320 points of content plus the title bar.
  assert.ok(leftFrame && Math.abs(leftFrame.width - 480) < 2 && leftFrame.height >= 320 && leftFrame.height < 380, `restored frame ${JSON.stringify(leftFrame)}`);
  assert.equal(fixture.events.filter((event) => event.event === "didEnterFullScreen").length, 1);
  assert.equal(didExit.displayId, target.displayId);

  if (other) {
    // And back to the main display.
    const mark = fixture.events.length;
    const back = await call("computer_use_move_to_display", { app: FIXTURE_NAME, display_id: main.displayId });
    assert.equal(back.failed, null, back.message);
    await fixture.waitFor(
      (event) => fixture.events.indexOf(event) >= mark && event.event === "didMove" && event.displayId === main.displayId,
      "AppKit window back on the main display",
    );
  }
  assert.ok(!logs.some((line) => /token|password/iu.test(line)));
});

test("the real helper refuses a window without full screen, and Main refuses Orvlet's own process", { skip: !enabled && "set ORVLET_TEST_REAL_COMPUTER_USE=1 on macOS", timeout: 240_000 }, async (t) => {
  await access(helperPath).catch(() => assert.fail(`Build the helper first: pnpm --dir packages/desktop prepare:computer-use (${helperPath})`));
  const directory = await mkdtemp(join(tmpdir(), "orvlet-full-screen-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const fixtureExecutable = await compileFixture(directory);

  const plain = wire([process.pid]);
  t.after(plain.dispose);
  if (!(await plain.controller.getStatus()).accessibility) {
    t.skip("Accessibility is not granted to the process running this test; nothing was requested.");
    return;
  }
  const fixture = await launchFixture(fixtureExecutable, ["--no-full-screen"]);
  t.after(() => fixture.close());
  const refused = await plain.call("computer_use_set_full_screen", { app: FIXTURE_NAME, full_screen: true });
  assert.equal(refused.failed, "full_screen_unsupported", JSON.stringify(refused));
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.equal(fixture.events.some((event) => event.event === "didEnterFullScreen"), false, "the window never entered full screen");

  // The same window counted as Orvlet's own process: Main refuses before the helper acts.
  const own = wire([fixture.pid]);
  t.after(own.dispose);
  const forbidden = await own.call("computer_use_set_full_screen", { app: FIXTURE_NAME, full_screen: true });
  assert.equal(forbidden.failed, "app_forbidden", JSON.stringify(forbidden));
});
