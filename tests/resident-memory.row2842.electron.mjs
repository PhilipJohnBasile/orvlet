// Row 2842 (specs/resident-memory.md): resident memory of the real built app, by process role, at idle and after a real
// task turn. Run: lane.sh app <who> -- node --import tsx tests/resident-memory.row2842.electron.mjs  (writes memory.json to
// ORVLET_TEST_OUT_DIR, or /tmp). The tree is every descendant of the Electron main process; roles come from the command line.
// Numbers are KiB of resident set size (ps) plus the physical footprint macOS reports (footprint, MiB, includes compressed
// pages) for each process. Compare two builds by running this file in each and diffing memory.json.
import { execFile } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { launchDesktop, startScriptedModel } from "./fixtures/desktop-session.mjs";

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

// Per-category physical footprint (footprint(1) without --noCategories), top rows only, for the processes that matter.
async function categoryBreakdown(pid) {
  try {
    const { stdout } = await run("footprint", ["-p", String(pid)], { timeout: 20_000, maxBuffer: 8 << 20 });
    return stdout.split("\n").filter((line) => /^\s+[\d,.]+\s+(KB|MB|GB)\s+/u.test(line)).slice(0, 14).map((line) => line.trim());
  } catch { return []; }
}

const model = await startScriptedModel(async () => ({ text: "Fixture reply." }));
let desktop;
const report = { row: 2842, startedAt: new Date().toISOString(), samples: {}, errors: [] };
try {
  desktop = await launchDesktop({ modelPort: model.port, name: "row2842-memory", launchTimeoutMs: 120_000, watchdogMs: 600_000 });
  const rootPid = desktop.app.process().pid;
  await delay(20_000);
  report.samples.idle = await sampleTree(rootPid);
  report.categories = {};
  for (const entry of report.samples.idle.processes) if (["local-host", "renderer", "main"].includes(entry.role)) report.categories[`${entry.role}-${entry.pid}`] = await categoryBreakdown(entry.pid);
  report.rendererResources = await desktop.page.evaluate(() => performance.getEntriesByType("resource").filter((entry) => /\.(js|wasm|css|json|woff2?)(\?|$)/u.test(entry.name)).map((entry) => ({ name: entry.name.split("/").slice(-1)[0], kb: Math.round((entry.decodedBodySize || entry.transferSize || 0) / 1024) })).sort((a, b) => b.kb - a.kb)).catch((error) => [String(error)]);
  report.rendererHeap = await desktop.page.evaluate(() => performance.memory ? { usedMiB: Math.round(performance.memory.usedJSHeapSize / 1048576), totalMiB: Math.round(performance.memory.totalJSHeapSize / 1048576) } : null).catch(() => null);
  console.log(`IDLE total rss ${report.samples.idle.totalRssMiB} MiB, footprint ${report.samples.idle.totalFootprintMiB} MiB`);
  const input = desktop.page.getByTestId("v4-composer-input");
  await input.click();
  await input.fill("hello memory");
  await desktop.page.getByTestId("v4-composer-send").click();
  await desktop.page.getByTestId("v4-timeline").getByText("Fixture reply.").first().waitFor({ timeout: 60_000 });
  await desktop.page.getByTestId("v4-stop").waitFor({ state: "hidden", timeout: 60_000 }).catch(() => {});
  await delay(5_000);
  report.samples.afterTask = await sampleTree(rootPid);
  console.log(`AFTER TASK total rss ${report.samples.afterTask.totalRssMiB} MiB, footprint ${report.samples.afterTask.totalFootprintMiB} MiB`);
  await delay(60_000);
  report.samples.idleAfter60s = await sampleTree(rootPid);
  console.log(`IDLE +60s total rss ${report.samples.idleAfter60s.totalRssMiB} MiB, footprint ${report.samples.idleAfter60s.totalFootprintMiB} MiB`);
  await delay(Number(process.env.ORVLET_ROW2842_LONG_IDLE_MS || 200_000));
  report.samples.idleAfterLong = await sampleTree(rootPid);
  console.log(`IDLE long total rss ${report.samples.idleAfterLong.totalRssMiB} MiB, footprint ${report.samples.idleAfterLong.totalFootprintMiB} MiB`);
} catch (error) {
  report.errors.push(error.stack || String(error));
} finally {
  if (desktop) await desktop.close();
  model.close();
  await writeFile(join(output, "memory.json"), JSON.stringify(report, null, 2));
  if (report.errors.length) { console.error(report.errors.join("\n")); process.exitCode = 1; }
}
