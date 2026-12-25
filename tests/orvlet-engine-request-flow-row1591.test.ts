// Row 1591 (specs/orvlet-engine-request-flow-row-1591.md): the measured request flow through the
// Host request schema, Main's request answer and the real release engine process. With
// ORVLET_ENGINE_TEST_QWEN3_DIR (mlx-community Qwen3-0.6B-4bit) the engine also serves one
// measured request, and Main's schema accepts the flow the engine reports.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { answerOrvletEngineRequest } from "../packages/desktop/src/main/orvletEngineRequests.ts";
import type { OrvletEngineSupervisor } from "../packages/desktop/src/main/orvletEngine.ts";
import { startOrvletEngineProcess } from "../packages/desktop/src/main/orvletEngineProcess.ts";
import { buildOrvletEngineOptions } from "../packages/shared/src/orvlet-engine-options.ts";
import { hostOrvletEngineRequestSchema } from "../packages/shared/src/orvlet-engine.ts";
import {
  orvletEngineMonitorSnapshotSchema,
  orvletEngineRequestFlowSchema,
  orvletEngineRequestFlowStatusSchema,
} from "../packages/shared/src/orvlet-engine-monitor.ts";
import { freshEngineBinary } from "./support/engineBinary.ts";

const run = promisify(execFile);
const requestId = "11111111-2222-4333-8444-555555555555";
const flowId = "3c1f0b8e-8f7d-4c55-9a1e-0d9e3c2b1a00";

test("the Host request schema takes a request id only for requestFlow, and no arguments for arming", () => {
  const base = { type: "orvlet-engine-request", requestId } as const;
  assert.equal(hostOrvletEngineRequestSchema.safeParse({ ...base, operation: "requestFlow", flowRequestId: flowId }).success, true);
  assert.equal(hostOrvletEngineRequestSchema.safeParse({ ...base, operation: "requestFlow" }).success, false);
  assert.equal(hostOrvletEngineRequestSchema.safeParse({ ...base, operation: "requestFlow", flowRequestId: "nope" }).success, false);
  assert.equal(hostOrvletEngineRequestSchema.safeParse({ ...base, operation: "requestFlowArm" }).success, true);
  assert.equal(hostOrvletEngineRequestSchema.safeParse({ ...base, operation: "requestFlowArm", flowRequestId: flowId }).success, false);
  assert.equal(hostOrvletEngineRequestSchema.safeParse({ ...base, operation: "requestFlowCancel", model: "x" }).success, false);
});

test("Main answers requestFlow, requestFlowArm and requestFlowCancel through the supervisor", async () => {
  const calls: string[] = [];
  const flow = {
    object: "orvlet.request_flow", requestId: flowId, time: 1, route: "/v1/chat/completions", outcome: "completed",
    durationMs: 10, tokens: { outputUpdates: 0 }, metrics: {}, overlapped: false,
    spans: [{ id: "request", kind: "request", name: "Request", startMs: 0, durationMs: 10 }], notReported: {},
  };
  const supervisor = {
    state: () => ({ process: "running" }),
    requestFlow: async (id: string) => { calls.push(`flow:${id}`); return orvletEngineRequestFlowSchema.parse(flow); },
    requestFlowArm: async () => { calls.push("arm"); return { armed: true, measuring: false }; },
    requestFlowCancel: async () => { calls.push("cancel"); return true; },
  } as unknown as OrvletEngineSupervisor;
  const read = await answerOrvletEngineRequest(supervisor, hostOrvletEngineRequestSchema.parse({
    type: "orvlet-engine-request", requestId, operation: "requestFlow", flowRequestId: flowId,
  }));
  assert.equal(read.ok, true);
  assert.equal((read.requestFlow as { requestId: string }).requestId, flowId);
  const armed = await answerOrvletEngineRequest(supervisor, hostOrvletEngineRequestSchema.parse({
    type: "orvlet-engine-request", requestId, operation: "requestFlowArm",
  }));
  assert.deepEqual(armed.requestFlowControl, { armed: true, measuring: false });
  const cancelled = await answerOrvletEngineRequest(supervisor, hostOrvletEngineRequestSchema.parse({
    type: "orvlet-engine-request", requestId, operation: "requestFlowCancel",
  }));
  assert.deepEqual(cancelled.requestFlowControl, { cancelled: true });
  assert.deepEqual(calls, [`flow:${flowId}`, "arm", "cancel"]);
});

const binary = process.env.ORVLET_ENGINE_TEST_BINARY ?? join(process.cwd(), "packages/desktop/native/orvlet-engine/.build/release/orvlet-engine");
const available = (await freshEngineBinary(binary)) !== null;

test("the real engine arms, cancels and reports request flows over its control channel", { skip: !available && "no fresh native engine" }, async () => {
  const home = await mkdtemp(join(tmpdir(), "orvlet-request-flow-"));
  const qwen3 = process.env.ORVLET_ENGINE_TEST_QWEN3_DIR;
  if (qwen3) {
    await mkdir(join(home, ".lmstudio/models/mlx-community"), { recursive: true });
    // An APFS clone with Hugging Face cache links resolved; library folders are read without following links.
    await run("/bin/cp", ["-cRL", qwen3, join(home, ".lmstudio/models/mlx-community/flow-qwen3")]);
  }
  const token = "cd".repeat(32);
  const engine = await startOrvletEngineProcess({ executablePath: binary, token,
    engineOptions: buildOrvletEngineOptions({}, home, home), env: { ...process.env, HOME: home },
    logger: { info() {}, warn() {} }, startTimeoutMs: 30_000 });
  try {
    assert.ok(engine.capabilities.includes("request-flow"), "ready lists request-flow");
    const armed = orvletEngineRequestFlowStatusSchema.parse(await engine.request("requestFlowArm"));
    assert.deepEqual(armed, { armed: true, measuring: false });
    assert.equal(orvletEngineMonitorSnapshotSchema.parse(await engine.request("monitor")).requestFlow?.armed, true);
    assert.deepEqual(await engine.request("requestFlowCancel"), { cancelled: true });
    assert.deepEqual(await engine.request("requestFlowCancel"), { cancelled: false });
    await assert.rejects(engine.request("requestFlow", { requestId: flowId }), /no measured flow/u);
    await assert.rejects(engine.request("requestFlow", {}), /needs a request id/u);
    if (!qwen3) return;

    await engine.request("load", { model: "lmstudio/mlx-community/flow-qwen3" }, { timeoutMs: 180_000 });
    const response = await fetch(`http://127.0.0.1:${engine.port}/v1/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "x-orvlet-stage-profile": "1" },
      body: JSON.stringify({ model: "lmstudio/mlx-community/flow-qwen3", messages: [{ role: "user", content: "Name three colors." }],
        temperature: 0, max_tokens: 24 }),
    });
    assert.equal(response.status, 200);
    const id = response.headers.get("x-request-id");
    assert.ok(id);
    await response.json();
    let raw: unknown;
    for (let attempt = 0; attempt < 50 && raw === undefined; attempt += 1) {
      raw = await engine.request("requestFlow", { requestId: id }).catch(() => undefined);
      if (raw === undefined) await new Promise((resolve) => setTimeout(resolve, 100));
    }
    const flow = orvletEngineRequestFlowSchema.parse(raw);
    assert.equal(flow.requestId, id);
    assert.equal(flow.stages?.architecture, "qwen3");
    const decode = flow.stages?.passes.find((pass) => pass.phase === "decode");
    assert.ok(decode && decode.stages.some((stage) => stage.stage === "attention"));
    const http = await fetch(`http://127.0.0.1:${engine.port}/orvlet/requests/${id}/flow`, { headers: { authorization: `Bearer ${token}` } });
    assert.equal(http.status, 200);
    assert.deepEqual(orvletEngineRequestFlowSchema.parse(await http.json()), flow, "the route and the control channel report the same flow");
    const monitor = orvletEngineMonitorSnapshotSchema.parse(await engine.request("monitor"));
    assert.equal(monitor.metrics.recent.find((entry) => entry.id === id)?.flow, true);
  } finally {
    await engine.stop();
    await rm(home, { recursive: true, force: true });
  }
});
