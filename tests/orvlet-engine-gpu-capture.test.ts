// Run with: pnpm exec tsx --test tests/orvlet-engine-gpu-capture.test.ts
// Rows 1346 and 1110 in Main (specs/orvlet-engine-power-and-diagnostics.md,
// specs/orvlet-engine-effective-bandwidth-v153-row-1110.md): the capture switch reaches the engine's
// launch environment only when the saved setting is on, a kept engine never captures, capture and the
// reference read need a running engine with the capability and never start one, and the Host/Main
// protocol validates folders and results.
import assert from "node:assert/strict";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import {
  hostOrvletEngineRequestSchema,
  hostOrvletEngineResultSchema,
  orvletEngineGpuCaptureOutcomeSchema,
  orvletEngineOutputMessageSchema,
  type OrvletEngineBandwidthReference,
} from "../packages/shared/src/orvlet-engine.ts";
import { answerOrvletEngineRequest, createOrvletEngineSupervisor } from "../packages/desktop/src/main/orvletEngine.ts";
import type { OrvletEngineProcess, startOrvletEngineProcess } from "../packages/desktop/src/main/orvletEngineProcess.ts";
import { createKeptEngineStarter } from "../packages/desktop/src/main/providerHost/providerHostEngine.ts";
import { startProviderHost } from "../packages/desktop/src/main/providerHost/providerHostClient.ts";
import { processIsAlive } from "../packages/desktop/src/main/providerHost/providerHostRecord.ts";

const logger = { info() {}, warn() {} };
const macOnly = process.platform !== "darwin" || process.arch !== "arm64";

const reference: OrvletEngineBandwidthReference = {
  measuredAt: 1_800_000_000, method: "metal-read-kernel", bufferBytes: 1 << 30, runs: 5,
  medianGBps: 512.3, bestGBps: 520.1, medianGpuSeconds: 0.002096, device: "Apple M5 Max",
};

function fakeProcess(capabilities: string[], answers: Record<string, unknown> = {}) {
  const requests: Array<{ method: string; params: Record<string, unknown> | undefined }> = [];
  const process: OrvletEngineProcess = {
    pid: 4242, port: 50_001, version: "0.1.0", capabilities,
    async request(method, params) {
      requests.push({ method, params });
      return answers[method] ?? { method };
    },
    onStatus: () => () => {},
    onDownloads: () => () => {},
    onExit: () => () => {},
    async stop() {},
  };
  return { process, requests };
}

function supervisorWith(options: {
  env?: NodeJS.ProcessEnv;
  capture?: () => boolean | Promise<boolean>;
  process: OrvletEngineProcess;
}) {
  const launches: NodeJS.ProcessEnv[] = [];
  let starts = 0;
  const supervisor = createOrvletEngineSupervisor({
    executablePath: process.execPath,
    env: options.env ?? {},
    logger,
    engineOptions: () => ({ idleUnloadSeconds: 900, promptReuse: true }),
    ...(options.capture ? { gpuCaptureEnabled: options.capture } : {}),
    startProcess: async (params) => {
      starts += 1;
      launches.push(params.env ?? {});
      return options.process;
    },
  });
  return { supervisor, launches, starts: () => starts };
}

const request = (fields: Record<string, unknown>) => ({ type: "orvlet-engine-request" as const, requestId: crypto.randomUUID(), ...fields });

test("the capture switch is set only from the saved setting, and an inherited one is dropped", { skip: macOnly && "Apple silicon only" }, async () => {
  const off = supervisorWith({ env: { MTL_CAPTURE_ENABLED: "1", KEEP: "yes" }, capture: () => false, process: fakeProcess([]).process });
  await off.supervisor.start();
  assert.equal(off.launches[0]?.MTL_CAPTURE_ENABLED, undefined, "off never sets the variable, even when Main inherited it");
  assert.equal(off.launches[0]?.KEEP, "yes", "the rest of the environment is passed on");
  await off.supervisor.dispose();

  const on = supervisorWith({ env: { KEEP: "yes" }, capture: async () => true, process: fakeProcess(["gpu-capture"]).process });
  await on.supervisor.start();
  assert.equal(on.launches[0]?.MTL_CAPTURE_ENABLED, "1");
  await on.supervisor.dispose();

  const broken = supervisorWith({ capture: () => { throw new Error("settings unreadable"); }, process: fakeProcess([]).process });
  await broken.supervisor.start();
  assert.equal(broken.launches[0]?.MTL_CAPTURE_ENABLED, undefined, "an unreadable setting means off");
  await broken.supervisor.dispose();

  const absent = supervisorWith({ env: { MTL_CAPTURE_ENABLED: "1" }, process: fakeProcess([]).process });
  await absent.supervisor.start();
  assert.equal(absent.launches[0]?.MTL_CAPTURE_ENABLED, undefined, "without the setting reader capture stays off");
  await absent.supervisor.dispose();
});

test("capture and the reference read need a running engine with the capability and never start one", { skip: macOnly && "Apple silicon only" }, async () => {
  const plain = fakeProcess(["openai-chat"]);
  const stopped = supervisorWith({ process: plain.process });
  for (const operation of ["bandwidthReference", "gpuCaptureCancel"] as const) {
    const answer = await answerOrvletEngineRequest(stopped.supervisor, request({ operation }));
    if (operation === "gpuCaptureCancel") assert.deepEqual(answer.gpuCapture, { cancelled: false });
    else assert.equal(answer.ok, false);
  }
  const arm = await answerOrvletEngineRequest(stopped.supervisor, request({ operation: "gpuCaptureArm", gpuCaptureDirectory: "/tmp" }));
  assert.equal(arm.ok, false);
  assert.match(arm.error ?? "", /not running/u);
  assert.equal(stopped.starts(), 0, "nothing here starts the engine");

  await stopped.supervisor.start();
  const refused = await answerOrvletEngineRequest(stopped.supervisor, request({ operation: "gpuCaptureArm", gpuCaptureDirectory: "/tmp" }));
  assert.equal(refused.ok, false);
  assert.match(refused.error ?? "", /started without GPU capture/u);
  const noReference = await answerOrvletEngineRequest(stopped.supervisor, request({ operation: "bandwidthReference" }));
  assert.match(noReference.error ?? "", /cannot measure a reference read/u);
  assert.deepEqual(plain.requests.map((entry) => entry.method), ["status"], "refusals never reach the engine");
  await stopped.supervisor.dispose();

  const capable = fakeProcess(["gpu-capture", "bandwidth-reference"], {
    bandwidthReference: reference, gpuCapture: { armed: true }, gpuCaptureCancel: { cancelled: true },
  });
  const running = supervisorWith({ capture: () => true, process: capable.process });
  await running.supervisor.start();
  const armed = await answerOrvletEngineRequest(running.supervisor, request({ operation: "gpuCaptureArm", gpuCaptureDirectory: "/Users/someone/Traces" }));
  assert.deepEqual(armed.gpuCapture, { armed: true });
  assert.deepEqual(capable.requests.at(-1), { method: "gpuCapture", params: { directory: "/Users/someone/Traces" } });
  const cancelled = await answerOrvletEngineRequest(running.supervisor, request({ operation: "gpuCaptureCancel" }));
  assert.deepEqual(cancelled.gpuCapture, { cancelled: true });
  assert.equal(capable.requests.at(-1)?.params, undefined, "cancel sends no arguments");
  const measured = await answerOrvletEngineRequest(running.supervisor, request({ operation: "bandwidthReference" }));
  assert.equal(measured.ok, true);
  assert.deepEqual(measured.bandwidthReference, reference);
  assert.equal(hostOrvletEngineResultSchema.safeParse({ type: "orvlet-engine-result", requestId: crypto.randomUUID(), ...measured }).success, true);
  await running.supervisor.dispose();

  const lying = fakeProcess(["bandwidth-reference"], { bandwidthReference: { ...reference, method: "dram-counter" } });
  const strict = supervisorWith({ process: lying.process });
  await strict.supervisor.start();
  const rejected = await answerOrvletEngineRequest(strict.supervisor, request({ operation: "bandwidthReference" }));
  assert.equal(rejected.ok, false, "a result that is not the controlled workload is refused");
  await strict.supervisor.dispose();
});

test("the Host request schema takes only an absolute trace folder, and only for arming", () => {
  const accepts = (fields: Record<string, unknown>) => hostOrvletEngineRequestSchema.safeParse(request(fields)).success;
  assert.equal(accepts({ operation: "gpuCaptureArm", gpuCaptureDirectory: "/Users/someone/Traces" }), true);
  assert.equal(accepts({ operation: "gpuCaptureArm" }), false, "arming needs a folder");
  assert.equal(accepts({ operation: "gpuCaptureArm", gpuCaptureDirectory: "Traces" }), false, "relative folders are refused");
  assert.equal(accepts({ operation: "monitor", gpuCaptureDirectory: "/tmp" }), false);
  assert.equal(accepts({ operation: "gpuCaptureCancel" }), true);
  assert.equal(accepts({ operation: "gpuCaptureCancel", logLimit: 1 }), false);
  assert.equal(accepts({ operation: "bandwidthReference" }), true);
  assert.equal(accepts({ operation: "bandwidthReference", model: "m" }), false);
  const message = hostOrvletEngineRequestSchema.safeParse(request({ operation: "clearMLXBufferCache", model: "m" }));
  assert.equal(message.success, false);
  assert.match(JSON.stringify(message.error?.issues), /Buffer-cache clear accepts no arguments/u);
});

test("the engine's gpuCapture event is a trace or an error, tied to a request id", () => {
  const event = (gpuCapture: Record<string, unknown>) => orvletEngineOutputMessageSchema.safeParse({ type: "event", event: "gpuCapture", gpuCapture });
  const requestId = "0f8f4d4e-3b3a-4f0e-9a51-5b9c7c2d1e6f";
  assert.equal(event({ path: "/Users/someone/Traces/orvlet-engine-20261006-190000.gputrace", requestId, bytes: 4096, startedAt: 1, finishedAt: 2 }).success, true);
  assert.equal(event({ error: "The capture was cancelled before a request ran." }).success, true);
  assert.equal(event({ path: "/a.gputrace", error: "both" }).success, false);
  assert.equal(event({}).success, false);
  assert.equal(orvletEngineGpuCaptureOutcomeSchema.safeParse({ path: "/a.gputrace", requestId: "not-a-uuid" }).success, false);
});

test("with capture on, a kept-engine Main starts the engine directly instead of through a keeper", async () => {
  const folder = await mkdtemp(join(tmpdir(), "orvlet-capture-kept-"));
  try {
    const direct: Array<NodeJS.ProcessEnv | undefined> = [];
    const directStart = (async (params) => {
      direct.push(params.env);
      return fakeProcess([]).process;
    }) as typeof startOrvletEngineProcess;
    const starter = createKeptEngineStarter({
      folder,
      setting: () => ({ enabled: true, idleMinutes: 30 }),
      keeperCommand: () => { throw new Error("the keeper must not be used while capturing"); },
      directStart,
    });
    const params = { executablePath: "/bin/false", token: "a".repeat(64), engineOptions: { idleUnloadSeconds: 900, promptReuse: true }, logger };
    await starter({ ...params, env: { MTL_CAPTURE_ENABLED: "1" } });
    assert.equal(direct.length, 1);
    assert.equal(direct[0]?.MTL_CAPTURE_ENABLED, "1");
    await assert.rejects(starter({ ...params, env: {} }), /keeper must not be used/u, "without capture the keeper is used as before");
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

const KEEPER_ENTRY = resolve("packages/desktop/src/main/providerHost/providerHostKeeperEntry.ts");
const FAKE_ENGINE = `
const http = require("node:http");
const readline = require("node:readline");
const out = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
const lines = readline.createInterface({ input: process.stdin });
lines.on("line", (line) => {
  const message = JSON.parse(line);
  if (message.type === "hello") {
    const server = http.createServer((request, response) => { response.writeHead(200); response.end("{}"); });
    const capture = process.env.MTL_CAPTURE_ENABLED === "1" ? "gpu-capture" : "no-gpu-capture";
    server.listen(0, "127.0.0.1", () => out({ type: "ready", protocol: 1, pid: process.pid, port: server.address().port, version: "fake-1", capabilities: [capture] }));
    return;
  }
  if (message.type === "request") out({ type: "response", id: message.id, ok: true, result: {} });
});
lines.on("close", () => process.exit(0));
`;

test("a kept engine never inherits the capture switch", { skip: macOnly && "Apple silicon only" }, async (t: TestContext) => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-capture-keeper-"));
  const pids = new Set<number>();
  t.after(async () => {
    for (const pid of pids) if (processIsAlive(pid)) try { process.kill(pid, "SIGKILL"); } catch { /* gone */ }
    await rm(root, { recursive: true, force: true });
  });
  const enginePath = join(root, "fake-engine.cjs");
  await writeFile(enginePath, FAKE_ENGINE);
  const wrapper = join(root, "engine.sh");
  await writeFile(wrapper, `#!/bin/sh\nexec "${process.execPath}" "${enginePath}"\n`);
  await chmod(wrapper, 0o700);
  const kept = await startProviderHost({
    command: { file: process.execPath, args: ["--import", "tsx", KEEPER_ENTRY], env: { ...process.env, MTL_CAPTURE_ENABLED: "1" } },
    folder: join(root, "run"),
    executablePath: wrapper,
    engineToken: "a".repeat(64),
    engineEnv: { MTL_CAPTURE_ENABLED: "1" },
    engineOptions: { idleUnloadSeconds: 900, promptReuse: true },
    idleMinutes: 30,
    logger,
    startTimeoutMs: 20_000,
  });
  pids.add(kept.pid);
  pids.add(kept.keeperPid);
  assert.deepEqual([...kept.capabilities], ["no-gpu-capture"], "the keeper drops MTL_CAPTURE_ENABLED from the engine's environment");
  await kept.stop();
});
