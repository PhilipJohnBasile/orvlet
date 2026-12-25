// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer, type Server } from "node:net";
import test from "node:test";
import {
  discoverLocalServers,
  isPortDiscoveryEnabled,
  parseListeningSockets,
  parseParentTable,
  selectEnvironmentListeners,
} from "../src/terminal/localServerDiscovery.js";

test("parsers read lsof field output and the ps parent table", () => {
  const sockets = parseListeningSockets("p10\ncnode\nn*:3000\nn[::1]:3000\nn127.0.0.1:5173\np20\ncpostgres\nn*:5432\nnbad\n");
  assert.deepEqual(sockets, [
    { pid: 10, command: "node", port: 3000 },
    { pid: 10, command: "node", port: 5173 },
    { pid: 20, command: "postgres", port: 5432 },
  ]);
  assert.equal(parseParentTable("  10  5\n  5  1\nx y\n").get(10), 5);
});

test("only listeners that descend from an environment-owned root are listed", () => {
  const parents = new Map([[10, 5], [5, 1], [20, 1]]);
  const sockets = parseListeningSockets("p10\ncnode\nn*:3000\np20\ncpostgres\nn*:5432\n");
  const list = selectEnvironmentListeners(sockets, parents, { terminal: [5], agent: [], script: [] });
  assert.deepEqual(list.map((e) => [e.port, e.owner, e.url]), [[3000, "terminal", "http://localhost:3000"]]);
});

test("discovery is disabled by ORVLET_PORT_DISCOVERY=0 or T3CODE_PORT_DISCOVERY=0 and then reads nothing", async () => {
  assert.equal(isPortDiscoveryEnabled({}), true);
  assert.equal(isPortDiscoveryEnabled({ T3CODE_PORT_DISCOVERY: "0" }), false);
  assert.equal(isPortDiscoveryEnabled({ ORVLET_PORT_DISCOVERY: "off" }), false);
  let reads = 0;
  const off = await discoverLocalServers({
    roots: () => ({ terminal: [1234], agent: [], script: [] }),
    env: () => ({ T3CODE_PORT_DISCOVERY: "0" }),
    read: async () => (reads += 1, ""),
  });
  assert.deepEqual(off, { enabled: false, servers: [] });
  assert.equal(reads, 0);
});

test("real process table: lists a port held by a child of an owned root, never one outside it, and makes no connection", { timeout: 60_000 }, async () => {
  let connections = 0;
  const outside: Server = createServer(() => undefined);
  outside.on("connection", () => (connections += 1));
  await new Promise<void>((resolve) => outside.listen(0, "127.0.0.1", resolve));
  const outsidePort = (outside.address() as { port: number }).port;
  // The owned root: a shell that starts a node server and prints its port.
  const script = "const s=require('net').createServer(()=>{});s.on('connection',()=>process.stdout.write('CONNECTED\\n'));s.listen(0,'127.0.0.1',()=>console.log('PORT '+s.address().port));setInterval(()=>{},1000)";
  const root = spawn("/bin/sh", ["-c", `"${process.execPath}" -e "${script}"; true`], { stdio: ["ignore", "pipe", "ignore"], detached: true });
  try {
    const port = await new Promise<number>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("no port")), 20_000);
      root.stdout.on("data", (chunk: Buffer) => {
        const match = /PORT (\d+)/u.exec(chunk.toString());
        if (match) {
          clearTimeout(timer);
          resolve(Number(match[1]));
        }
      });
    });
    const owned = await discoverLocalServers({ roots: () => ({ terminal: [], agent: [], script: [root.pid!] }) });
    assert.equal(owned.enabled, true);
    const ports = owned.servers.map((entry) => entry.port);
    assert.ok(ports.includes(port), `owned port ${port} listed in ${ports.join(",")}`);
    assert.ok(!ports.includes(outsidePort), "a port outside the environment is not listed");
    assert.equal(owned.servers.find((entry) => entry.port === port)?.url, `http://localhost:${port}`);
    assert.equal(connections, 0, "discovery opened no connection to the outside port");
    const off = await discoverLocalServers({ roots: () => ({ terminal: [], agent: [], script: [root.pid!] }), env: () => ({ ORVLET_PORT_DISCOVERY: "0" }) });
    assert.deepEqual(off.servers, []);
  } finally {
    try {
      process.kill(-root.pid!, "SIGKILL");
    } catch {
      root.kill("SIGKILL");
    }
    outside.close();
  }
});
