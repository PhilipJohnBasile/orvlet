import assert from "node:assert/strict";
import test from "node:test";
import { createOrvletEngineSupervisor } from "../packages/desktop/src/main/orvletEngine.ts";
import type { OrvletEngineProcess, OrvletEngineExit } from "../packages/desktop/src/main/orvletEngineProcess.ts";
function fixture(methodToWaitFor = "modelDetails") {
  let release!: (value: unknown) => void, requested!: () => void;
  const arrived = new Promise<void>(resolve => { requested = resolve; });
  const reply = new Promise<unknown>(resolve => { release = resolve; });
  const exits = new Set<(exit: OrvletEngineExit) => void>();
  const native: OrvletEngineProcess = { pid: 1, port: 50004, version: "test", capabilities: [],
    async request(method) { if (method === methodToWaitFor) { requested(); return reply; } return undefined; },
    onStatus: () => () => {}, onDownloads: () => () => {}, onActivity: () => () => {}, onExit: listener => { exits.add(listener); return () => { exits.delete(listener); }; },
    async stop() { for (const listener of exits) listener({ code: 0, signal: null, expected: true }); } };
  const supervisor = createOrvletEngineSupervisor({ executablePath: process.execPath, env: {},
    logger: { info() {}, warn() {} }, engineOptions: () => ({ idleUnloadSeconds: 900, promptReuse: true }),
    artifactRegistry: "/tmp/unused-plan-measurement-registry", startProcess: async () => native });
  return { supervisor, arrived, release: (value: unknown) => release(value) };
}
test("Main stamps its current generation rather than trusting a native field", async () => {
  const current = fixture();
  try {
    const request = current.supervisor.library("modelDetails", { repository: "o/m", format: "mlx" });
    await current.arrived; current.release({ id: "o/m", measuredPlanSpeeds: [], measuredPlanGeneration: 999 });
    const result = await request as { measuredPlanGeneration: number };
    assert.equal(result.measuredPlanGeneration, current.supervisor.state().generation);
    assert.notEqual(result.measuredPlanGeneration, 999);
  } finally { await current.supervisor.stop(); }
});
test("Main rejects a late old-process details response after observed process exit", async () => {
  const stale = fixture();
  try {
    const request = stale.supervisor.library("modelDetails", { repository: "o/m", format: "mlx" });
    await stale.arrived; const rejected = assert.rejects(request, /engine changed while model details/u);
    await stale.supervisor.stop(); stale.release({ id: "o/m", measuredPlanSpeeds: [] }); await rejected;
  } finally { await stale.supervisor.stop(); }
});

test("Main refuses a benchmark reply from an exited Engine before parsing or publishing it", async () => {
  const stale = fixture("benchmark");
  try {
    await stale.supervisor.library("listModels");
    const request = stale.supervisor.benchmark({});
    await stale.arrived; const rejected = assert.rejects(request, /Engine restarted during the benchmark/u);
    await stale.supervisor.stop(); stale.release({}); await rejected;
  } finally { await stale.supervisor.stop(); }
});
