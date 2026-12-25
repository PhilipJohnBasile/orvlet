// Run with: pnpm exec tsx --test packages/services/test/gameEngineNetplaySession.row2882.test.ts
// Row 2882: two clients with their own UDP sockets play a rollback session through a lossy, delaying relay and
// end on the same digest as the in-order reference. Control: the same session with no loss and no latency needs no rollback.
import assert from "node:assert/strict";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createGameEngine } from "../src/game-engine/gameEngineHost.js";

async function builtProject() {
  const ws = await mkdtemp(join(tmpdir(), "orvlet-game-net-"));
  const engine = createGameEngine(async () => true, { rootDir: () => join(ws, ".data"), env: () => process.env });
  const scope = { taskId: "task-1", workspacePath: ws };
  const created = await engine.handle({ ...scope, request: { kind: "create", name: "Star Runner", target: "web" } });
  if (created.kind !== "project") throw new Error("unreachable");
  const built = await engine.handle({ ...scope, request: { kind: "build", projectId: created.project.id } });
  assert.equal(built.kind, "build");
  return { ws, engine, scope, id: created.project.id, root: await realpath(join(ws, created.project.folder)) };
}

test("two clients over real UDP sockets converge under latency and packet loss", async () => {
  const { ws, engine, scope, id } = await builtProject();
  try {
    const response = await engine.handle({ ...scope, request: { kind: "netplay", projectId: id, frames: 600, latencyFrames: 6, lossPercent: 10, transport: "udp" } });
    assert.equal(response.kind, "netplay");
    if (response.kind !== "netplay") throw new Error("unreachable");
    const report = response.report;
    assert.equal(report.transport, "udp");
    assert.equal(report.digestMatch, true, JSON.stringify(report.notes));
    assert.equal(report.finalDigestA, report.finalDigestB);
    assert.ok(report.network && report.network.sent > 600, "datagrams were really sent");
    assert.ok(report.network.dropped > 0, "the relay dropped datagrams");
    assert.ok(report.network.delivered > 0);
    assert.ok(report.rollbacks > 0, "late inputs forced rollbacks");
    assert.ok(report.resimulatedFrames > 0);
  } finally {
    await engine.stopAll();
    await rm(ws, { recursive: true, force: true });
  }
});

test("control: with no latency and no loss the two clients still match and drop nothing", async () => {
  const { ws, engine, scope, id } = await builtProject();
  try {
    const response = await engine.handle({ ...scope, request: { kind: "netplay", projectId: id, frames: 300, latencyFrames: 0, lossPercent: 0, transport: "udp" } });
    if (response.kind !== "netplay") throw new Error("unreachable");
    assert.equal(response.report.digestMatch, true);
    assert.equal(response.report.network?.dropped, 0);
  } finally {
    await engine.stopAll();
    await rm(ws, { recursive: true, force: true });
  }
});
