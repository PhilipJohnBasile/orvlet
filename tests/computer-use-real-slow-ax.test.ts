// Real-helper regression for the CUA04 `getAppState` timeout (specs/computer-use.md, "App state";
// parity rows 778/777). Opt-in: ORVLET_TEST_REAL_COMPUTER_USE=1 on macOS with Accessibility already
// granted (read without prompting; the test skips otherwise). Path: Main's real controller (with its
// own 25-second getAppState timeout) -> the real helper client -> the built Swift helper ->
// Accessibility -> tests/fixtures/computer-use-slow-ax-fixture.swift, an app whose main thread
// answers Accessibility slowly. It never sends input and starts no screen capture.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { access, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createComputerUseHelperClient } from "../packages/desktop/src/main/computerUse/computerUseHelperClient.ts";
import { createComputerUseController } from "../packages/desktop/src/main/computerUse/computerUseController.ts";
import { timeoutFor } from "../packages/desktop/src/main/computerUse/computerUseCommandTimeouts.ts";
import { formatAppState } from "../apps/orvlet-cli/packages/core/src/tool/handlers/computer-use-format.ts";

const root = fileURLToPath(new URL("../", import.meta.url));
const helperPath = process.env.ORVLET_TEST_COMPUTER_USE_HELPER ?? join(root, "packages/desktop/resources/computer-use/orvlet-computer-use");
const enabled = process.platform === "darwin" && process.env.ORVLET_TEST_REAL_COMPUTER_USE === "1";

async function compileFixture(directory: string): Promise<string> {
  const output = join(directory, "computer-use-slow-ax-fixture");
  await promisify(execFile)(
    "/usr/bin/swiftc",
    ["-O", "-target", `${process.arch === "arm64" ? "arm64" : "x86_64"}-apple-macos14.0`, join(root, "tests/fixtures/computer-use-slow-ax-fixture.swift"), "-o", output],
    { timeout: 180_000 },
  );
  return output;
}

async function launch(executable: string, args: string[]): Promise<{ pid: number; close(): Promise<void> }> {
  const child = spawn(executable, args, { stdio: ["pipe", "pipe", "ignore"] });
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  const ready = await new Promise<{ pid: number }>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("fixture did not start")), 20_000);
    createInterface({ input: child.stdout }).on("line", (line) => {
      try {
        const event = JSON.parse(line) as { event: string; pid: number };
        if (event.event === "ready") {
          clearTimeout(timer);
          resolve(event);
        }
      } catch {
        // not an event
      }
    });
  });
  return {
    pid: ready.pid,
    async close() {
      child.stdin.end();
      // The main thread may be inside a stalled answer; do not wait for it.
      child.kill("SIGKILL");
      await exited;
    },
  };
}

function controller() {
  const logs: string[] = [];
  const logger = { info: (message: string) => logs.push(message), warn: (message: string) => logs.push(message) };
  return createComputerUseController({
    platform: "darwin",
    darwinMajorVersion: 23,
    helperPath,
    createHelper: (executablePath) => createComputerUseHelperClient({ executablePath, logger }),
    hostProcessIds: [process.pid],
    hostBundleIds: [],
    indicator: { show: () => {}, hide: () => {} },
    teachOverlay: { show: () => {}, hide: () => {} },
    onStatusChanged: () => {},
    logger,
    idleHideMs: 50,
  });
}

test("formatAppState tells the model when the app stopped answering", () => {
  const text = formatAppState({ elements: [], truncated: true, unresponsive: true, windowTitle: "W" }, "Busy");
  assert.match(text, /partial: the app stopped answering accessibility requests/u);
  assert.doesNotMatch(text, /raise max_elements/u);
  assert.match(formatAppState({ elements: [], truncated: true }, "Big"), /raise max_elements/u);
});

test("get_app_state on an app whose main thread stalls returns a partial tree inside Main's timeout", { skip: !enabled && "set ORVLET_TEST_REAL_COMPUTER_USE=1 on macOS", timeout: 300_000 }, async (t) => {
  await access(helperPath).catch(() => assert.fail(`Build the helper first: pnpm --dir packages/desktop prepare:computer-use (${helperPath})`));
  const probe = createComputerUseHelperClient({ executablePath: helperPath, logger: { info: () => {}, warn: () => {} } });
  const permissions = (await probe.request("permissions", {}, { timeoutMs: 10_000 })) as { accessibility?: boolean };
  await probe.terminate();
  if (permissions.accessibility !== true) {
    t.skip("Accessibility is not granted to this process tree; nothing was requested");
    return;
  }
  const directory = await mkdtemp(join(tmpdir(), "orvlet-slow-ax-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const fixture = await compileFixture(directory);
  const main = controller();
  t.after(() => main.dispose());
  const mainTimeout = timeoutFor({ method: "getAppState", app: "x" });
  assert.equal(mainTimeout, 25_000);

  for (const args of [["--delay", "30"], ["--delay", "30", "--slow-window"], ["--delay", "0"]]) {
    const app = await launch(fixture, args);
    try {
      const started = Date.now();
      const result = await main.execute({
        hostKey: "slow-ax-test",
        sessionId: "slow-ax",
        turnId: `turn-${args.join("")}`,
        ownerWindowId: 1,
        requestId: `request-${args.join("")}`,
        command: { method: "getAppState", app: `pid:${app.pid}`, screenshot: false },
        interrupt: () => {},
      });
      const elapsed = Date.now() - started;
      assert.ok(result.ok, `${args.join(" ")}: ${JSON.stringify(result)}`);
      const state = result.result as { elements: Array<{ role: string; title?: string }>; truncated: boolean; unresponsive?: boolean };
      const label = `${args.join(" ")} answered in ${elapsed} ms`;
      t.diagnostic(`${label}: ${state.elements.length} elements, truncated ${state.truncated}, unresponsive ${state.unresponsive ?? false}`);
      if (args[1] === "0") {
        // The same window answering at once: the whole tree, nothing marked.
        assert.equal(state.truncated, false, label);
        assert.equal(state.unresponsive, undefined, label);
        assert.equal(state.elements.filter((element) => element.title?.startsWith("Slow item")).length, 6, label);
      } else {
        assert.equal(state.truncated, true, label);
        assert.equal(state.unresponsive, true, label);
        assert.ok(elapsed < 6_000, `${label}: a stalled app ends the read at once`);
        if (!args.includes("--slow-window")) {
          assert.ok(state.elements.some((element) => element.role === "AXButton" && element.title === "Responsive button"), label);
        }
      }
      assert.ok(elapsed < mainTimeout, label);
    } finally {
      await app.close();
    }
  }
});

// CUA04 replay finding (row 778): a hung app (main thread blocked, not one slow view) used to be
// reported as `no_window` ("Open or focus a window first") after 4.5 s, which sends the model the
// wrong way. tests/fixtures/computer-use-cua04-target.swift blocks its main thread on `hang <s>`.
test("get_app_state on a hung app answers app_unresponsive at once instead of no_window", { skip: !enabled && "set ORVLET_TEST_REAL_COMPUTER_USE=1 on macOS", timeout: 300_000 }, async (t) => {
  await access(helperPath).catch(() => assert.fail(`Build the helper first: pnpm --dir packages/desktop prepare:computer-use (${helperPath})`));
  const probe = createComputerUseHelperClient({ executablePath: helperPath, logger: { info: () => {}, warn: () => {} } });
  const permissions = (await probe.request("permissions", {}, { timeoutMs: 10_000 })) as { accessibility?: boolean };
  await probe.terminate();
  if (permissions.accessibility !== true) {
    t.skip("Accessibility is not granted to this process tree; nothing was requested");
    return;
  }
  const directory = await mkdtemp(join(tmpdir(), "orvlet-cua04-target-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const executable = join(directory, "computer-use-cua04-target");
  await promisify(execFile)(
    "/usr/bin/swiftc",
    ["-O", "-target", `${process.arch === "arm64" ? "arm64" : "x86_64"}-apple-macos14.0`, join(root, "tests/fixtures/computer-use-cua04-target.swift"), "-o", executable],
    { timeout: 180_000 },
  );
  const main = controller();
  t.after(() => main.dispose());
  const child = spawn(executable, [], { stdio: ["pipe", "pipe", "ignore"] });
  t.after(() => void child.kill("SIGKILL"));
  const events: Array<{ event: string; pid?: number }> = [];
  createInterface({ input: child.stdout }).on("line", (line) => {
    try {
      events.push(JSON.parse(line) as { event: string; pid?: number });
    } catch {
      // not an event
    }
  });
  const until = async (name: string) => {
    for (const started = Date.now(); !events.some((event) => event.event === name); ) {
      if (Date.now() - started > 20_000) assert.fail(`target never printed ${name}: ${JSON.stringify(events)}`);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  };
  await until("ready");
  const pid = events.find((event) => event.event === "ready")!.pid!;
  const read = (turn: string) =>
    main.execute({
      hostKey: "hung-test",
      sessionId: "hung",
      turnId: turn,
      ownerWindowId: 1,
      requestId: `request-${turn}`,
      command: { method: "getAppState", app: `pid:${pid}`, screenshot: false },
      interrupt: () => {},
    });
  // Answering normally first: the two-window target is read.
  const answering = await read("before");
  assert.ok(answering.ok, JSON.stringify(answering));
  child.stdin.write("hang 40\n");
  await until("hanging");
  const started = Date.now();
  const hung = await read("hung");
  const elapsed = Date.now() - started;
  t.diagnostic(`hung app answered in ${elapsed} ms: ${JSON.stringify(hung)}`);
  assert.equal(!hung.ok && hung.error.code, "app_unresponsive", JSON.stringify(hung));
  assert.match(!hung.ok ? hung.error.message : "", /not answering Accessibility/u);
  assert.ok(elapsed < 4_000, `${elapsed} ms: the first unanswered window read ends the request`);
});
