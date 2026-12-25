// Matched source-Electron artifact serving measurement. Scripted provider; real Write tool and installed protocol.
import { execFile } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { launchDesktop, startScriptedModel } from "./fixtures/desktop-session.mjs";

import assert from "node:assert/strict";
import { createHash } from "node:crypto";

const run = promisify(execFile);
const output = process.env.ORVLET_TEST_OUT_DIR || `/tmp/orvlet-row2842-${process.pid}`;
await mkdir(output, { recursive: true });

function role(command) {
  if (command.trim().startsWith("orvlet-cli")) return "agent-cli";
  if (command.trim().startsWith("orvlet-host")) return "local-host";
  if (/node-repl-mcp/u.test(command)) return "node-repl-mcp";
  if (/foundation-models/u.test(command)) return "foundation-models";
  if (command.trim().startsWith("Orvlet ")) return "main";
  if (/--type=renderer/u.test(command)) return "renderer";
  if (/--type=gpu-process/u.test(command)) return "gpu";
  if (/--type=utility/u.test(command)) return /network/u.test(command) ? "utility-network" : "utility";
  if (/orvlet-engine/u.test(command)) return "engine";
  if (/orvlet\.cjs|\bagent\b/u.test(command) && !/Electron Helper|\.app\/Contents\/Frameworks/u.test(command)) return "agent";
  if (/Electron Helper|Helper \(/u.test(command)) return "helper-other";
  if (/\.app\/Contents\/MacOS\/|Electron$/u.test(command)) return "main";
  return "other";
}

async function sampleTree(rootPid) {
  const { stdout } = await run("ps", ["-axo", "pid=,ppid=,rss=,comm=,command="], { maxBuffer: 64 << 20 });
  const rows = stdout.split("\n").filter(Boolean).map((line) => {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S.*?)\s{2,}|^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/u.exec(line);
    const m2 = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s*(.*)$/u.exec(line);
    return m2 ? { pid: Number(m2[1]), ppid: Number(m2[2]), rssKiB: Number(m2[3]), comm: m2[4], command: m2[5] || m2[4] } : (match ? null : null);
  }).filter(Boolean);
  const inTree = new Map([[rootPid, rows.find((row) => row.pid === rootPid)]]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const row of rows) if (!inTree.has(row.pid) && inTree.has(row.ppid)) { inTree.set(row.pid, row); grew = true; }
  }
  const processes = [];
  for (const row of inTree.values()) {
    if (!row) continue;
    let footprintMiB = null;
    try {
      const { stdout: text } = await run("footprint", ["-p", String(row.pid), "--noCategories"], { timeout: 15_000 });
      const match = /Footprint:\s+([\d.]+)\s+(KB|MB|GB)/iu.exec(text);
      if (match) footprintMiB = Number(match[1]) * ({ KB: 1 / 1024, MB: 1, GB: 1024 }[match[2].toUpperCase()]);
    } catch { /* the process may have ended */ }
    processes.push({ pid: row.pid, ppid: row.ppid, comm: row.comm.split("/").slice(-1)[0], role: role(row.command), rssMiB: Math.round(row.rssKiB / 1024 * 10) / 10, footprintMiB: footprintMiB === null ? null : Math.round(footprintMiB * 10) / 10, command: row.command.slice(0, 160) });
  }
  const byRole = {};
  for (const entry of processes) {
    const slot = (byRole[entry.role] ??= { count: 0, rssMiB: 0, footprintMiB: 0 });
    slot.count += 1;
    slot.rssMiB = Math.round((slot.rssMiB + entry.rssMiB) * 10) / 10;
    slot.footprintMiB = Math.round((slot.footprintMiB + (entry.footprintMiB ?? 0)) * 10) / 10;
  }
  const total = (key) => Math.round(processes.reduce((sum, entry) => sum + (entry[key] ?? 0), 0) * 10) / 10;
  return { processes, byRole, totalRssMiB: total("rssMiB"), totalFootprintMiB: total("footprintMiB") };
}

const report = { row: 2842, mechanism: "artifact-response-bodies", startedAt: new Date().toISOString(), provider: "scripted loopback; real production Write tool", samples: {}, workload: {}, errors: [] };
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const size = 18 * 1024 * 1024;
const entry = "<h1>Memory budget artifact</h1>";
const assetHash = digest(Buffer.alloc(size, 65));
const versionHash = digest(JSON.stringify({ v: 1, entry: "index.html", files: [
  { path: "index.html", sha256: digest(entry), size: Buffer.byteLength(entry) },
  { path: "payload.txt", sha256: assetHash, size },
].sort((a, b) => a.path.localeCompare(b.path)) }));
let desktop;
let toolResult;
let releaseTask;
let taskReached;
const reached = new Promise((resolve) => { taskReached = resolve; });
const release = new Promise((resolve) => { releaseTask = resolve; });
const model = await startScriptedModel(async (_text, body, offersTools) => {
  if (!offersTools) return { text: "Artifact memory task" };
  const tools = body.messages.filter((message) => message.role === "tool");
  if (!tools.length) return { toolCall: { id: "row2842-write", name: "Write", arguments: { file_path: join(desktop.fixture.workspace, "memory-budget.txt"), content: "row2842 real production tool result\n" } } };
  toolResult = tools.at(-1).content;
  taskReached();
  await release;
  return { text: "Memory task completed." };
});
async function sample(label) {
  report.samples[label] = await sampleTree(desktop.app.process().pid);
  report.samples[label].mainUsage = await desktop.app.evaluate(() => process.memoryUsage());
  await writeFile(join(output, "memory.json"), JSON.stringify(report, null, 2));
  console.log(label, JSON.stringify(report.samples[label].byRole));
}
async function workload(label, url, method, count) {
  const points = [];
  let sampling = true;
  const monitor = (async () => {
    while (sampling) {
      const { stdout } = await run("ps", ["-p", String(desktop.app.process().pid), "-o", "rss="]);
      points.push({ at: Date.now(), mainRssMiB: Number(stdout.trim()) / 1024 });
      await delay(100);
    }
  })();
  try {
    // Real installed protocol, same artifact partition and authorization. No alternate handler.
    const responses = await desktop.app.evaluate(async ({ session }, args) => {
      const partition = session.fromPartition("persist:orvlet-artifacts");
      globalThis.row2842Responses = await Promise.all(Array.from({ length: args.count }, () => partition.fetch(args.url, { method: args.method })));
      return globalThis.row2842Responses.map((response) => ({ status: response.status, csp: response.headers.get("content-security-policy") }));
    }, { url, method, count });
    assert.ok(responses.every((response) => response.status === 200 && response.csp));
    await sample(label);
    const consumed = await desktop.app.evaluate(async () => {
      const results = await Promise.all(globalThis.row2842Responses.map(async (response) => {
        const reader = response.body?.getReader();
        let bytes = 0;
        let valid = true;
        if (reader) for (;;) {
          const part = await reader.read();
          if (part.done) break;
          bytes += part.value.length;
          for (const byte of part.value) if (byte !== 65) valid = false;
        }
        return { bytes, valid };
      }));
      delete globalThis.row2842Responses;
      return results;
    });
    assert.ok(consumed.every((item) => item.valid && item.bytes === (method === "HEAD" ? 0 : size)));
    report.workload[label] = { method, count, bytesPerResponse: size, responses, consumed };
  } finally { sampling = false; await monitor; report.workload[label] = { ...report.workload[label], rssSamples: points, peakMainRssMiB: Math.max(...points.map((point) => point.mainRssMiB)) }; }
}
try {
  desktop = await launchDesktop({ modelPort: model.port, name: "row2842-artifacts", launchTimeoutMs: 120_000, watchdogMs: 600_000,
    extraEnv: { ORVLET_DISABLE_FOUNDATION_MODELS_BRIDGE: "1", ORVLET_DISABLE_FIXED_REMOTE_DEBUGGING_PORT: "1" } });
  await delay(20_000);
  await sample("idle");
  await desktop.page.getByTestId("v4-composer-input").fill("Write memory-budget.txt with the requested verification marker.");
  await desktop.page.getByTestId("v4-composer-send").click();
  const approvalEnd = Date.now() + 90_000;
  let reachedTask = false;
  reached.then(() => { reachedTask = true; });
  report.approvals = [];
  while (!reachedTask && Date.now() < approvalEnd) {
    const panel = desktop.page.getByTestId("permission-panel");
    const allow = panel.locator('[data-permission-option-kind="allowOnce"]');
    if (await allow.count()) {
      report.approvals.push(await panel.innerText());
      await allow.first().focus(); await allow.first().press("Enter");
    }
    await delay(200);
  }
  assert.ok(reachedTask, "real tool result reached provider");
  report.toolResult = toolResult;
  assert.equal(await readFile(join(desktop.fixture.workspace, "memory-budget.txt"), "utf8"), "row2842 real production tool result\n");
  await sample("realTaskActive");
  releaseTask();
  await desktop.page.getByText("Memory task completed.").first().waitFor({ timeout: 60_000 });
  await delay(5_000);
  await sample("afterTask");
  const mounted = await desktop.page.evaluate(async ({ entry, size, versionHash }) => window.orvlet.artifacts.mount({
    scopeKey: "row2842-measurement", entry: "index.html", versionHash,
    files: [{ path: "index.html", data: new TextEncoder().encode(entry) }, { path: "payload.txt", data: new Uint8Array(size).fill(65) }],
  }), { entry, size, versionHash });
  await sample("beforeArtifactRequests");
  const url = mounted.url.replace(/index.html$/u, "payload.txt");
  await workload("diskHead", url, "HEAD", 16);
  await workload("diskGet", url, "GET", 8);
  await delay(60_000);
  await sample("idleAfter60s");
  report.engine = { observed: Object.values(report.samples).some((sample) => sample.byRole.engine), inference: "NOT RUN: isolated profile has no model; no model download, copy or real profile access authorized" };
} catch (error) { report.errors.push(error.stack || String(error)); }
finally {
  releaseTask();
  if (desktop) { report.pageErrors = desktop.pageErrors; await desktop.close(); }
  model.close();
  await writeFile(join(output, "memory.json"), JSON.stringify(report, null, 2));
  if (report.errors.length) { console.error(report.errors.join("\n")); process.exitCode = 1; }
}
