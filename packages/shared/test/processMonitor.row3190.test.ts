import assert from "node:assert/strict";
import test from "node:test";
import { buildMonitoredProcesses, parsePsSnapshot, ProcessHistory } from "../src/process-monitor.ts";

const L = (pid: number, ppid: number, cpu: number, rss: number, cmd: string) => `${pid} ${ppid} ${cpu} ${rss} Wed Nov  4 22:12:01 2026 ${cmd}`;
const SNAP = [
  L(100, 1, 0.1, 1000, "/usr/bin/other thing HOME=/x"),
  L(200, 1, 0.0, 5000, "/bin/zsh -c sleep 600 ORVLET_SESSION_ID=task-1 PATH=/bin API_TOKEN=sk-abcdefghijklmnopqrstuvwx"),
  L(201, 200, 12.5, 2048, "sleep 600 PATH=/bin"),
  L(300, 1, 0.0, 4000, "-zsh TERM=xterm"),
  L(301, 300, 3.0, 8192, "node server.js --token=abc123abc123abc123abc123 TERM=xterm"),
  "garbage line",
].join("\n");

test("parse, own by task env or ancestor, and by terminal shell; env text never returned", () => {
  const rows = parsePsSnapshot(SNAP);
  assert.equal(rows.length, 5);
  const history = new ProcessHistory();
  const list = buildMonitoredProcesses(rows, [{ terminalId: "t1", shellPid: 300 }], 9999, history);
  assert.deepEqual(list.map((p) => p.pid).sort(), [200, 201, 301]);
  assert.deepEqual(list.find((p) => p.pid === 201)!.owner, { kind: "task", taskId: "task-1" });
  assert.deepEqual(list.find((p) => p.pid === 301)!.owner, { kind: "terminal", terminalId: "t1" });
  for (const p of list) {
    assert.ok(!/ORVLET_SESSION_ID|API_TOKEN|sk-abcdefgh|abc123abc123/u.test(p.command), p.command);
  }
  assert.equal(list.find((p) => p.pid === 201)!.rssBytes, 2048 * 1024);
  assert.equal(buildMonitoredProcesses(rows, [], 200, history).some((p) => p.pid === 200), false, "own pid is never listed");
});

test("history keeps samples per process and drops a process that is gone", () => {
  const rows = parsePsSnapshot(SNAP);
  const history = new ProcessHistory();
  for (let i = 0; i < 70; i += 1) buildMonitoredProcesses(rows, [], 9999, history);
  assert.equal(history.get(201, "Wed Nov 4 22:12:01 2026").length, 60);
  buildMonitoredProcesses(rows.filter((r) => r.pid !== 201), [], 9999, history);
  assert.equal(history.get(201, "Wed Nov 4 22:12:01 2026").length, 0);
});
