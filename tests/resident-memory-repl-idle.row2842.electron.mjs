// Row 2842 cut (b), node REPL helper on first use. Same sampling as resident-memory.row2842.electron.mjs; a second turn makes the
// scripted model call mcp__node_repl__js once. Expected: no node-repl-mcp process at launch or after a plain turn, one after the call.
// (base description) Row 2842 (specs/resident-memory.md): resident memory of the real built app, by process role, at idle and after a real
// task turn. Run: lane.sh app <who> -- node --import tsx tests/resident-memory.row2842.electron.mjs  (writes memory.json to
// ORVLET_TEST_OUT_DIR, or /tmp). The tree is every descendant of the Electron main process; roles come from the command line.
// Numbers are KiB of resident set size (ps) plus the physical footprint macOS reports (footprint, MiB, includes compressed
// pages) for each process. Compare two builds by running this file in each and diffing memory.json.
import { execFile } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import assert from "node:assert/strict";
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

const REPL_MARKER = "[[ROW2842_REPL]]";
let callId = 0;
const toolResultsAfterLastUser = (body) => {
  const messages = body.messages ?? [];
  const lastUser = messages.map((message) => message.role).lastIndexOf("user");
  return { lastUser, results: messages.slice(lastUser + 1).filter((message) => message.role === "tool") };
};
const model = await startScriptedModel(async (text, body, offersTools) => {
  if (!offersTools || !text.includes(REPL_MARKER)) return { text: "Fixture reply." };
  const { results } = toolResultsAfterLastUser(body);
  if (results.length === 0) {
    return { toolCall: { id: `call_${(callId += 1)}`, name: "mcp__node_repl__js", arguments: { title: "Compute a number", code: "nodeRepl.write('repl-ok ' + (6 * 7));" } } };
  }
  return { text: `REPL finished: ${JSON.stringify(results.at(-1).content).slice(0, 300)}` };
});
let desktop;
const report = { row: 2842, cut: "gap-only-five-minute-repl-idle-and-reuse", startedAt: new Date().toISOString(), samples: {}, checks: [], errors: [] };
const replCount = (sample) => sample.byRole["node-repl-mcp"]?.count ?? 0;
try {
  desktop = await launchDesktop({ modelPort: model.port, name: "row2842-repl", launchTimeoutMs: 120_000, watchdogMs: 900_000 });
  const rootPid = desktop.app.process().pid;
  const page = desktop.page;
  await delay(20_000);
  report.samples.idle = await sampleTree(rootPid);
  report.checks.push(`launch: node-repl-mcp processes = ${replCount(report.samples.idle)} (footprint total ${report.samples.idle.totalFootprintMiB} MiB)`);
  assert.equal(replCount(report.samples.idle), 0, "no REPL helper at launch");
  const send = async (text) => {
    const input = page.getByTestId("v4-composer-input");
    await input.click();
    await input.fill(text);
    await page.getByTestId("v4-composer-send").click();
  };
  await send("hello memory");
  await page.getByTestId("v4-timeline").getByText("Fixture reply.").first().waitFor({ timeout: 60_000 });
  await page.getByTestId("v4-stop").waitFor({ state: "hidden", timeout: 60_000 }).catch(() => {});
  await delay(5_000);
  report.samples.afterTask = await sampleTree(rootPid);
  report.checks.push(`after a plain task turn: node-repl-mcp processes = ${replCount(report.samples.afterTask)} (footprint total ${report.samples.afterTask.totalFootprintMiB} MiB)`);
  assert.equal(replCount(report.samples.afterTask), 0, "no REPL helper after a plain turn");

  await send(`run the repl ${REPL_MARKER}`);
  const end = Date.now() + 120_000;
  report.approvals = [];
  let finished = false;
  while (Date.now() < end) {
    if (await page.getByText("REPL finished:").count()) { finished = true; break; }
    const panel = page.getByTestId("permission-panel");
    const option = panel.locator('[data-permission-option-kind="allowOnce"]');
    if (await option.count()) {
      report.approvals.push((await panel.innerText().catch(() => "")).split("\n").slice(0, 6));
      const pressed = option.first();
      await pressed.focus();
      await pressed.press("Enter");
      await pressed.waitFor({ state: "detached", timeout: 10_000 }).catch(() => {});
    }
    await delay(150);
  }
  const finalText = await page.getByText("REPL finished:").first().innerText().catch(() => "");
  report.replResultText = finalText;
  const offered = model.requests.filter((request) => request.text?.includes(REPL_MARKER)).length;
  report.modelRequestsForReplTurn = offered;
  assert.ok(finished, "the REPL turn finished");
  assert.match(finalText, /repl-ok 42/u, "the model received the normal REPL result");
  await delay(3_000);
  report.samples.afterRepl = await sampleTree(rootPid);
  report.checks.push(`after the REPL call: node-repl-mcp processes = ${replCount(report.samples.afterRepl)} (footprint total ${report.samples.afterRepl.totalFootprintMiB} MiB)`);
  assert.equal(replCount(report.samples.afterRepl), 1, "the REPL helper runs after its first use");
  await page.screenshot({ path: join(output, "after-repl.png") }).catch(() => {});
  const firstPid = report.samples.afterRepl.processes.find(entry => entry.role === "node-repl-mcp").pid;
  report.idleStartedAt = new Date().toISOString();
  await writeFile(join(output, "memory.json"), JSON.stringify(report, null, 2));
  for (let elapsed = 0; elapsed < 330_000; elapsed += 30_000) {
    await delay(30_000);
    console.log("REPL idle observation", elapsed + 30_000);
  }
  report.samples.afterIdle = await sampleTree(rootPid);
  assert.equal(replCount(report.samples.afterIdle), 0, "five-minute idle releases the REPL helper");
  assert.ok(!report.samples.afterIdle.processes.some(entry => entry.pid === firstPid), "original helper is absent");
  await send(`run the repl again ${REPL_MARKER}`);
  const reuseDeadline = Date.now() + 120_000;
  while (Date.now() < reuseDeadline) {
    if (await page.getByText("REPL finished:").count() >= 2) break;
    const option = page.getByTestId("permission-panel").locator('[data-permission-option-kind="allowOnce"]');
    if (await option.count()) {
      await option.first().focus(); await option.first().press("Enter");
      await option.first().waitFor({ state: "detached", timeout: 10_000 }).catch(() => {});
    }
    await delay(150);
  }
  assert.ok(await page.getByText("REPL finished:").count() >= 2, "tool works again after idle release");
  assert.match(await page.getByText("REPL finished:").last().innerText(), /repl-ok 42/u);
  report.samples.afterReuse = await sampleTree(rootPid);
  assert.equal(replCount(report.samples.afterReuse), 1);
  assert.notEqual(report.samples.afterReuse.processes.find(entry => entry.role === "node-repl-mcp").pid, firstPid);
  report.passed = true;

} catch (error) {
  report.errors.push(error.stack || String(error));
} finally {
  if (desktop) await desktop.close();
  model.close();
  await writeFile(join(output, "memory.json"), JSON.stringify(report, null, 2));
  if (report.errors.length) { console.error(report.errors.join("\n")); process.exitCode = 1; }
}
