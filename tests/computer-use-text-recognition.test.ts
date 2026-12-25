// Run with: pnpm exec tsx --test tests/computer-use-text-recognition.test.ts
// specs/chronicle-screen-memory.md, "Text recognition helper": recognizeText runs on its own helper
// instance with a bound long enough for a cold Vision load, so a slow or timed-out recognition never
// holds or ends the screenshot-only helper. Uses fake helpers (Node child processes) and a recording
// client; no real helper, screen or permission is involved.
import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { test } from "node:test";
import {
  createComputerUseHelperClient,
  type ComputerUseHelperClient,
} from "../packages/desktop/src/main/computerUse/computerUseHelperClient.ts";
import { createComputerUseController } from "../packages/desktop/src/main/computerUse/computerUseController.ts";
import type { ComputerUseControllerOptions } from "../packages/desktop/src/main/computerUse/computerUseControllerTypes.ts";
import {
  TEXT_RECOGNITION_HELPER_IDLE_MS,
  TEXT_RECOGNITION_TIMEOUT_MS,
} from "../packages/desktop/src/main/computerUse/computerUseTextRecognition.ts";

const IMAGE = Buffer.from("fake-jpeg-bytes").toString("base64");
const image = (label: string) => ({ data: Buffer.from(label).toString("base64") });

// recognizeText answers "text of <label>" for an image whose bytes are <label>; "stall" never
// answers and "slow" answers after 400 ms. The Appshot path's methods answer at once.
const FAKE_HELPER = `
const readline = require("node:readline");
process.stdout.write(JSON.stringify({ type: "ready", protocolVersion: 6, helperVersion: "test", osVersion: "0" }) + "\\n");
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const request = JSON.parse(line);
  const reply = (body) => process.stdout.write(JSON.stringify({ type: "response", id: request.id, ...body }) + "\\n");
  if (request.method === "recognizeText") {
    const label = Buffer.from(request.params.data, "base64").toString("utf8");
    if (label === "stall") return;
    const answer = () => reply({ ok: true, result: { text: "text of " + label, lines: [] } });
    return label === "slow" ? setTimeout(answer, 400) : answer();
  }
  if (request.method === "permissions") return reply({ ok: true, result: { accessibility: true, screenRecording: true } });
  if (request.method === "frontmostWindow") return reply({ ok: true, result: { app: { name: "Notes", bundleId: "com.apple.Notes", pid: 321 }, window: { windowId: 9, title: "List" } } });
  if (request.method === "screenshot") return reply({ ok: true, result: { app: { name: "Notes" }, windowTitle: "List", coordinateSpace: "px", screenshot: { mimeType: "image/jpeg", data: "${IMAGE}", width: 800, height: 600 } } });
  reply({ ok: true, result: { performed: true } });
});
`;

interface Spawned {
  children: ChildProcessWithoutNullStreams[];
}

function fakeHelperFactory(spawned: Spawned) {
  return () =>
    createComputerUseHelperClient({
      executablePath: process.execPath,
      logger: { info: () => {}, warn: () => {} },
      startTimeoutMs: 5_000,
      forceKillDelayMs: 500,
      spawnProcess: () => {
        const child = spawn(process.execPath, ["-e", FAKE_HELPER], { stdio: ["pipe", "pipe", "pipe"] });
        spawned.children.push(child);
        return child;
      },
    });
}

const exited = (child: ChildProcessWithoutNullStreams): boolean => child.exitCode !== null || child.signalCode !== null;

async function waitFor(check: () => boolean, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("condition not met in time");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function within<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise,
    new Promise<T>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${what} did not finish within ${ms} ms`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

function setup(overrides: Partial<ComputerUseControllerOptions> = {}) {
  const agent: Spawned = { children: [] };
  const shooter: Spawned = { children: [] };
  const ocr: Spawned = { children: [] };
  const controller = createComputerUseController({
    platform: "darwin",
    darwinMajorVersion: 27,
    helperPath: "/fake",
    createHelper: fakeHelperFactory(agent),
    createPreviewHelper: fakeHelperFactory(shooter),
    createTextRecognitionHelper: fakeHelperFactory(ocr),
    hostProcessIds: [4242],
    hostBundleIds: [],
    indicator: { show: () => {}, hide: () => {} },
    onStatusChanged: () => {},
    logger: { info: () => {}, warn: () => {} },
    previewHelperIdleMs: 60_000,
    ...overrides,
  });
  const all = () => [...agent.children, ...shooter.children, ...ocr.children];
  return { controller, agent, shooter, ocr, all };
}

test("recognizeText goes only to its own helper instance, with role ocr and the cold-load bound", async () => {
  const requests: Array<{ client: string; method: string; timeoutMs?: number }> = [];
  const roles: string[] = [];
  const recording = (client: string) => (): ComputerUseHelperClient => ({
    setDiagnosticRole: (role) => roles.push(`${client}:${role}`),
    request: async (method, _params, options) => {
      requests.push({ client, method, ...(options?.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }) });
      return method === "recognizeText" ? { text: "Build failed", lines: [] } : {};
    },
    terminate: async () => {},
    closeIdle: async () => "closed",
    isRunning: () => true,
  });
  const controller = createComputerUseController({
    platform: "darwin",
    darwinMajorVersion: 27,
    helperPath: "/fake",
    createHelper: recording("agent"),
    createPreviewHelper: recording("shooter"),
    createTextRecognitionHelper: recording("ocr"),
    hostProcessIds: [4242],
    hostBundleIds: [],
    indicator: { show: () => {}, hide: () => {} },
    onStatusChanged: () => {},
    logger: { info: () => {}, warn: () => {} },
  });

  assert.equal(await controller.recognizeText({ data: IMAGE }), "Build failed");
  await controller.dispose();

  assert.deepEqual(requests, [{ client: "ocr", method: "recognizeText", timeoutMs: TEXT_RECOGNITION_TIMEOUT_MS }]);
  assert.deepEqual(roles, ["ocr:ocr"]);
  // Cold loads measured on 2026-10-14 took 19 s, more than 20 s and 68 s (row 76 receipt).
  assert.equal(TEXT_RECOGNITION_TIMEOUT_MS, 120_000);
  // The loaded recognizer survives Chronicle's longest interval (600 s) between ticks.
  assert.ok(TEXT_RECOGNITION_HELPER_IDLE_MS > 600_000);
});

test("a stalled recognition does not delay an Appshot-style capture on the capture helper", async (t) => {
  const { controller, agent, shooter, ocr, all } = setup();
  t.after(async () => {
    await controller.dispose();
    for (const child of all()) if (!exited(child)) child.kill("SIGKILL");
  });

  const stalled = controller.recognizeText(image("stall"));
  const stalledOutcome = stalled.then(() => "resolved", (error: { code?: string }) => error.code ?? "rejected");
  await waitFor(() => ocr.children.length === 1);

  const captured = await within(controller.captureFrontmostWindow(), 3_000, "captureFrontmostWindow");
  assert.equal(captured.ok, true);
  // One capture process (specs/computer-use.md): the Appshot ran in the agent's capture helper.
  assert.equal(agent.children.length, 1);
  assert.equal(shooter.children.length, 0);
  assert.notEqual(agent.children[0], ocr.children[0]);

  // Quit with the recognition in flight: the busy text recognition helper is terminated at once.
  await controller.dispose();
  assert.equal(await within(stalledOutcome, 3_000, "the stalled recognition"), "helper_unavailable");
  await waitFor(() => all().every(exited));
});

test("a recognition timeout ends only the text recognition helper; the next recognition starts a fresh one", async (t) => {
  const { controller, agent, ocr, all } = setup({ textRecognitionTimeoutMs: 300 });
  t.after(async () => {
    await controller.dispose();
    for (const child of all()) if (!exited(child)) child.kill("SIGKILL");
  });

  assert.equal((await controller.captureFrontmostWindow()).ok, true);
  await assert.rejects(controller.recognizeText(image("stall")), (error: { code?: string }) => error.code === "timeout");
  await waitFor(() => exited(ocr.children[0]!));

  assert.equal((await controller.captureFrontmostWindow()).ok, true);
  assert.equal(agent.children.length, 1, "the capture helper was not restarted");
  assert.equal(exited(agent.children[0]!), false, "the capture helper keeps running");

  assert.equal(await controller.recognizeText(image("hello")), "text of hello");
  assert.equal(ocr.children.length, 2, "a fresh text recognition helper answered");
});

test("the idle end never interrupts a recognition in flight, then ends the idle helper", async (t) => {
  const { controller, ocr, all } = setup({ textRecognitionHelperIdleMs: 150 });
  t.after(async () => {
    await controller.dispose();
    for (const child of all()) if (!exited(child)) child.kill("SIGKILL");
  });

  // The quick one settles while the slow one (400 ms, longer than the idle time) is still queued.
  const [quick, slow] = await Promise.all([controller.recognizeText(image("hello")), controller.recognizeText(image("slow"))]);
  assert.equal(quick, "text of hello");
  assert.equal(slow, "text of slow");
  assert.equal(await controller.recognizeText(image("slow")), "text of slow");
  assert.equal(ocr.children.length, 1, "one process served every recognition");
  assert.equal(exited(ocr.children[0]!), false);

  await waitFor(() => exited(ocr.children[0]!), 2_000);
  assert.equal(await controller.recognizeText(image("again")), "text of again");
  assert.equal(ocr.children.length, 2, "after the idle end, the next recognition starts a fresh helper");
});

test("Stop keeps the text recognition helper; dispose closes it naturally and refuses later requests", async (t) => {
  const { controller, ocr, all } = setup();
  t.after(async () => {
    for (const child of all()) if (!exited(child)) child.kill("SIGKILL");
  });

  assert.equal(await controller.recognizeText(image("one")), "text of one");
  await controller.stop();
  assert.equal(await controller.recognizeText(image("two")), "text of two");
  assert.equal(ocr.children.length, 1, "Stop did not end the text recognition helper");

  await controller.dispose();
  const child = ocr.children[0]!;
  await waitFor(() => exited(child));
  assert.equal(child.exitCode, 0, "the idle helper closed on stdin EOF");
  assert.equal(child.signalCode, null);
  await assert.rejects(controller.recognizeText(image("three")), (error: { code?: string }) => error.code === "helper_unavailable");
  assert.equal(ocr.children.length, 1, "no helper starts after disposal");
  await waitFor(() => all().every(exited));
});
