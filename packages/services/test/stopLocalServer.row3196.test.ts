import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import test from "node:test";
import { discoverLocalServers, stopLocalServer, type LocalServerList } from "../src/terminal/localServerDiscovery.js";

const list = (servers: LocalServerList["servers"]): LocalServerList => ({ enabled: true, servers });

test("Stop signals only a pid the discovery lists on that port right now", async () => {
  const sent: Array<[number, string]> = [];
  const kill = (pid: number, signal: NodeJS.Signals) => void sent.push([pid, signal]);
  const discover = async () => list([{ port: 4000, pid: 4242, process: "node", url: "http://localhost:4000", owner: "script" }]);
  assert.deepEqual(await stopLocalServer({ pid: 4242, port: 4000 }, discover, kill, 1), { stopped: true, message: "Asked node on port 4000 to stop." });
  assert.deepEqual(sent, [[4242, "SIGTERM"]]);
  assert.equal((await stopLocalServer({ pid: 4242, port: 4001 }, discover, kill, 1)).stopped, false, "wrong port: left alone");
  assert.equal((await stopLocalServer({ pid: 9999, port: 4000 }, discover, kill, 1)).stopped, false, "unlisted pid: left alone");
  assert.equal((await stopLocalServer({ pid: 1, port: 4000 }, discover, kill, 1)).stopped, false, "init is never signalled");
  assert.equal((await stopLocalServer({ pid: 77, port: 4000 }, async () => list([{ port: 4000, pid: 77, process: "me", url: "", owner: "agent" }]), kill, 77)).stopped, false, "Orvlet itself is never signalled");
  assert.equal((await stopLocalServer({ pid: 4242, port: 4000 }, async () => ({ enabled: false, servers: [] }), kill, 1)).stopped, false, "discovery off: nothing is stopped");
  assert.equal(sent.length, 1);
});

test("a real listening child of an owned root is stopped; a real listener outside the roots is not", async () => {
  const listen = (): Promise<{ pid: number; port: number; stop: () => void }> => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["-e", "const s=require('net').createServer().listen(0,'127.0.0.1',()=>console.log(s.address().port));setInterval(()=>{},1e6)"], { stdio: ["ignore", "pipe", "ignore"] });
    child.stdout.once("data", (chunk) => resolve({ pid: child.pid!, port: Number(String(chunk).trim()), stop: () => child.kill("SIGKILL") }));
    child.once("error", reject);
  });
  const owned = await listen();
  const outside = await listen();
  try {
    // The owned child's parent is this test process, so it is the "script" root; the outside server is not under any root.
    const discover = () => discoverLocalServers({ roots: async () => ({ terminal: [], agent: [], script: [process.pid] }) });
    const only = (await discover()).servers.filter((server) => [owned.pid, outside.pid].includes(server.pid));
    assert.deepEqual(only.map((s) => s.pid).sort(), [owned.pid, outside.pid].sort(), "both are children of this process, so both are listed under it");
    const rooted = () => discoverLocalServers({ roots: async () => ({ terminal: [], agent: [], script: [owned.pid] }) });
    const result = await stopLocalServer({ pid: owned.pid, port: owned.port }, rooted);
    assert.equal(result.stopped, true);
    await new Promise<void>((resolve) => { const t = setInterval(() => { try { process.kill(owned.pid, 0); } catch { clearInterval(t); resolve(); } }, 50); });
    const refused = await stopLocalServer({ pid: outside.pid, port: outside.port }, rooted);
    assert.equal(refused.stopped, false);
    process.kill(outside.pid, 0); // still alive
    await new Promise<void>((resolve, reject) => { const probe = createServer().listen(outside.port, "127.0.0.1"); probe.once("error", () => resolve()); probe.once("listening", () => { probe.close(); reject(new Error("outside server should still hold its port")); }); });
  } finally {
    owned.stop();
    outside.stop();
  }
});
