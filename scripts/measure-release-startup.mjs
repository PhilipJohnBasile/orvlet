#!/usr/bin/env node
// Release metrics (row 1618): startup time and steady-state memory of a packaged Orvlet app.
//
// Launches the packaged executable named by ORVLET_PACKAGED_EXECUTABLE one instance at a time with a
// temporary isolated profile (HOME, userData, ORVLET_HOME, mock keychain) and no accounts. Each run
// launches once on a fresh profile ("first launch") and once more on the same profile ("relaunch").
// The OS file cache is not purged (that needs root), so "first launch" means a fresh profile, not a
// cold disk cache.
//
// The first launch of each run ends, after its memory snapshot, by pressing the welcome screen's
// "Start Orvlet" (and "Don't trust" if the folder-trust prompt appears), so the relaunch opens the
// workspace shell. Nothing else is clicked; the composer is never touched.
//
// Optional ORVLET_MEASURE_TRACE=1 adds one extra fresh-profile launch that records a Chromium trace
// through Electron contentTracing (started as soon as Playwright attaches to Main) and a renderer CPU
// profile through the DevTools protocol, and summarizes the busiest events, scripts and functions.
//
// Output: <ORVLET_MEASURE_OUTPUT>/startup-memory.json (and startup-trace-summary.json with tracing).
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(join(root, "packages/desktop/package.json"));
const { _electron: electron } = require("playwright-core");

const executablePath = process.env.ORVLET_PACKAGED_EXECUTABLE;
if (!executablePath) {
  console.error("ORVLET_PACKAGED_EXECUTABLE must name the packaged app executable.");
  process.exit(2);
}
const output = resolve(process.env.ORVLET_MEASURE_OUTPUT || join(tmpdir(), "orvlet-release-metrics"));
const runs = Math.max(1, Number.parseInt(process.env.ORVLET_MEASURE_RUNS || "5", 10));
const settleMs = Math.max(0, Number.parseInt(process.env.ORVLET_MEASURE_SETTLE_MS || "10000", 10));
const withTrace = process.env.ORVLET_MEASURE_TRACE === "1";
const secretEnvName = /(?:API[_-]?KEY|ACCESS[_-]?KEY|PRIVATE[_-]?KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|AUTH)/i;

function isolatedEnv(home) {
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !secretEnvName.test(name)),
  );
  const orvletHome = join(home, ".orvlet");
  const env = {
    ...inherited,
    HOME: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_CACHE_HOME: join(home, ".cache"),
    ORVLET_DATA_BASE_DIR: home,
    ORVLET_DESKTOP_HOME_DIR: home,
    ORVLET_DESKTOP_USER_DATA_DIR: join(home, ".config/Orvlet"),
    ORVLET_DESKTOP_SESSION_DATA_DIR: join(home, ".config/Orvlet/session"),
    ORVLET_DESKTOP_APPLICATION_NAME: `Orvlet Metrics ${process.pid}`,
    ORVLET_HOME: orvletHome,
    ORVLET_SESSION_DB_PATH: join(orvletHome, "cli", "db", "db.sqlite"),
    LANG: "en_US.UTF-8",
    LC_ALL: "en_US.UTF-8",
  };
  delete env.NODE_OPTIONS;
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.ORVLET_PACKAGED_EXECUTABLE;
  return env;
}

async function processTree(rootPid) {
  const { stdout } = await execFileAsync("ps", ["-axo", "pid=,ppid=,rss=,args="], {
    maxBuffer: 16 * 1024 * 1024,
  });
  const rows = stdout
    .split("\n")
    .map((line) => line.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/u))
    .filter(Boolean)
    .map((match) => ({ pid: Number(match[1]), ppid: Number(match[2]), rssKb: Number(match[3]), args: match[4] }));
  const byParent = new Map();
  for (const row of rows) {
    const list = byParent.get(row.ppid) ?? [];
    list.push(row);
    byParent.set(row.ppid, list);
  }
  const tree = [];
  const pending = rows.filter((row) => row.pid === rootPid);
  while (pending.length > 0) {
    const row = pending.shift();
    tree.push(row);
    pending.push(...(byParent.get(row.pid) ?? []));
  }
  return tree;
}

// Only the executable name, never full arguments (they can contain local paths).
function commandName(args) {
  const executable = args.match(/^(.*?)(?:\s+--|\s+-[a-zA-Z]|$)/u)?.[1] ?? args;
  return executable.split("/").pop();
}

function classify(row, metricsByPid, rootPid) {
  if (row.pid === rootPid) return "main";
  const metric = metricsByPid.get(row.pid);
  const name = `${metric?.serviceName ?? ""} ${metric?.name ?? ""}`;
  if (/orvlet-host|local host/iu.test(name)) return "localHost";
  if (/orvlet-cron-scheduler/iu.test(name)) return "scheduler";
  if (/--type=renderer/u.test(row.args)) return "renderer";
  if (/--type=gpu-process/u.test(row.args)) return "gpu";
  if (/NetworkService/u.test(row.args)) return "network";
  if (/--type=utility/u.test(row.args)) return "otherUtility";
  // The bundled agent runs as `orvlet-cli` under the Local Host.
  if (commandName(row.args) === "orvlet-cli" || /\/Resources\/orvlet\//u.test(row.args)) return "agent";
  if (/\/Resources\/[^/]+\/orvlet-[\w-]+(?:\s|$)/u.test(row.args)) return "nativeHelper";
  return "otherChild";
}

async function memorySnapshot(app) {
  const rootPid = app.process().pid;
  const metrics = await app.evaluate(({ app: electronApp }) =>
    electronApp.getAppMetrics().map((metric) => ({
      pid: metric.pid,
      type: metric.type,
      name: metric.name ?? null,
      serviceName: metric.serviceName ?? null,
      workingSetKb: metric.memory?.workingSetSize ?? null,
      peakWorkingSetKb: metric.memory?.peakWorkingSetSize ?? null,
    })),
  );
  const metricsByPid = new Map(metrics.map((metric) => [metric.pid, metric]));
  const tree = await processTree(rootPid);
  const rssKbByRole = {};
  const processes = tree.map((row) => {
    const role = classify(row, metricsByPid, rootPid);
    rssKbByRole[role] = (rssKbByRole[role] ?? 0) + row.rssKb;
    return { pid: row.pid, role, rssKb: row.rssKb, command: commandName(row.args) };
  });
  const totalRssKb = processes.reduce((sum, row) => sum + row.rssKb, 0);
  return { totalRssKb, rssKbByRole, processCount: processes.length, processes, electronMetrics: metrics };
}

// The first interactive screen: the welcome screen on a fresh profile, the workspace shell (its
// Settings control) afterwards. It reads the DOM, since a dialog can hide roles.
const firstScreenProbe = `(() => {
  const labels = [...document.querySelectorAll("button")].map(
    (button) => button.getAttribute("aria-label")?.trim() || button.textContent?.trim() || "",
  );
  // The welcome dialog opens over the shell, so it is checked first.
  if (labels.includes("Get started") || labels.includes("Skip for now")) return "welcome";
  if (labels.includes("Settings")) return "workspace";
  return null;
})()`;

async function launchOnce(home, label, { completeWelcome = false, trace = null } = {}) {
  const started = performance.now();
  const app = await electron.launch({
    executablePath,
    args: ["--use-mock-keychain"],
    env: isolatedEnv(home),
    timeout: 90_000,
  });
  const launchedMs = performance.now() - started;
  try {
    if (trace) {
      await app.evaluate(({ contentTracing }) =>
        contentTracing.startRecording({
          recording_mode: "record-continuously",
          trace_buffer_size_in_kb: 64 * 1024,
          included_categories: ["electron", "blink", "loading", "v8", "toplevel", "devtools.timeline"],
        }),
      );
    }
    const page = await app.firstWindow({ timeout: 90_000 });
    const firstWindowMs = performance.now() - started;
    let cdp = null;
    if (trace) {
      cdp = await page.context().newCDPSession(page);
      await cdp.send("Profiler.enable");
      await cdp.send("Profiler.setSamplingInterval", { interval: 200 });
      await cdp.send("Profiler.start");
    }
    await page.waitForFunction(
      () => Boolean(window.orvlet) && document.body.innerText.trim().length > 30,
      undefined,
      { timeout: 90_000 },
    );
    const rendererReadyMs = performance.now() - started;
    let firstScreen = null;
    let firstScreenMs = null;
    try {
      const handle = await page.waitForFunction(firstScreenProbe, undefined, { timeout: 30_000 });
      firstScreen = await handle.jsonValue();
      firstScreenMs = performance.now() - started;
    } catch {
      firstScreen = null;
    }
    const navigation = await page.evaluate(() => {
      const entry = performance.getEntriesByType("navigation")[0];
      return entry
        ? {
            domContentLoadedMs: Math.round(entry.domContentLoadedEventEnd),
            loadEventMs: Math.round(entry.loadEventEnd),
          }
        : null;
    });
    if (trace) {
      await new Promise((done) => setTimeout(done, 3000));
      const { profile } = await cdp.send("Profiler.stop");
      await writeFile(trace.cpuProfilePath, JSON.stringify(profile));
      await app.evaluate(({ contentTracing }, path) => contentTracing.stopRecording(path), trace.tracePath);
    }
    const bodyText = await page.locator("body").innerText();
    const failureText = /Something went wrong|Failed to initialize|Application error/iu.test(bodyText);
    await new Promise((done) => setTimeout(done, settleMs));
    const memory = await memorySnapshot(app);
    const scripts = await page.evaluate(() =>
      performance
        .getEntriesByType("resource")
        .map((entry) => entry.name.split(/[?#]/u)[0])
        .filter((name) => name.endsWith(".js"))
        .map((name) => name.split("/").pop()),
    );
    let welcomeCompleted = false;
    if (completeWelcome && firstScreen === "welcome") {
      await page.getByRole("button", { name: "Get started", exact: true }).click();
      await page.getByRole("button", { name: "Skip for now", exact: true }).click();
      const trust = page.getByRole("button", { name: "Don't trust", exact: true });
      await trust.waitFor({ timeout: 5000 }).catch(() => {});
      if (await trust.isVisible()) await trust.click();
      welcomeCompleted = await page
        .waitForFunction(`${firstScreenProbe} === "workspace"`, undefined, { timeout: 30_000 })
        .then(() => true)
        .catch(() => false);
    }
    return {
      label,
      launchedMs: Math.round(launchedMs),
      firstWindowMs: Math.round(firstWindowMs),
      rendererReadyMs: Math.round(rendererReadyMs),
      firstScreen,
      firstScreenMs: firstScreenMs === null ? null : Math.round(firstScreenMs),
      navigation,
      scriptsLoadedBySettle: scripts.length,
      settingsChunkLoaded: scripts.some((name) => name.startsWith("SettingsPage-")),
      welcomeCompleted,
      failureText,
      memoryAfterSettle: memory,
    };
  } finally {
    await app.close().catch(() => {});
  }
}

function stats(values) {
  const list = values.filter((value) => typeof value === "number").sort((a, b) => a - b);
  if (list.length === 0) return null;
  const median = list.length % 2 ? list[(list.length - 1) / 2] : (list[list.length / 2 - 1] + list[list.length / 2]) / 2;
  return { n: list.length, min: list[0], median, max: list[list.length - 1] };
}

function summarize(samples) {
  const pick = (fn) => stats(samples.map(fn));
  return {
    launchedMs: pick((s) => s.launchedMs),
    firstWindowMs: pick((s) => s.firstWindowMs),
    rendererReadyMs: pick((s) => s.rendererReadyMs),
    firstScreenMs: pick((s) => s.firstScreenMs),
    firstScreens: [...new Set(samples.map((s) => s.firstScreen))],
    totalRssMb: pick((s) => Math.round(s.memoryAfterSettle.totalRssKb / 1024)),
    mainRssMb: pick((s) => Math.round((s.memoryAfterSettle.rssKbByRole.main ?? 0) / 1024)),
    rendererRssMb: pick((s) => Math.round((s.memoryAfterSettle.rssKbByRole.renderer ?? 0) / 1024)),
    localHostRssMb: pick((s) => Math.round((s.memoryAfterSettle.rssKbByRole.localHost ?? 0) / 1024)),
    gpuRssMb: pick((s) => Math.round((s.memoryAfterSettle.rssKbByRole.gpu ?? 0) / 1024)),
    agentRssMb: pick((s) => Math.round((s.memoryAfterSettle.rssKbByRole.agent ?? 0) / 1024)),
    schedulerRssMb: pick((s) => Math.round((s.memoryAfterSettle.rssKbByRole.scheduler ?? 0) / 1024)),
    otherRssMb: pick((s) => {
      const known = ["main", "renderer", "localHost", "gpu", "agent", "scheduler"];
      const other = Object.entries(s.memoryAfterSettle.rssKbByRole)
        .filter(([role]) => !known.includes(role))
        .reduce((sum, [, kb]) => sum + kb, 0);
      return Math.round(other / 1024);
    }),
  };
}

const shortUrl = (url) => url.replace(/^.*?\/(app\.asar|Resources)\//u, "$1/").replace(/^file:\/\/.*\/out\//u, "out/");
const top = (map, count) =>
  [...map.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, count)
    .map(([name, us]) => ({ name, totalMs: Math.round(us / 1000) }));

async function traceSummary(tracePath) {
  const parsed = JSON.parse(await readFile(tracePath, "utf8"));
  const events = Array.isArray(parsed) ? parsed : parsed.traceEvents ?? [];
  const byName = new Map();
  const byScript = new Map();
  for (const event of events) {
    if (event.ph !== "X" || typeof event.dur !== "number") continue;
    const key = `${event.cat}::${event.name}`;
    byName.set(key, (byName.get(key) ?? 0) + event.dur);
    const url = event.args?.data?.url ?? event.args?.fileName ?? event.args?.data?.fileName;
    if (typeof url === "string" && url.length > 0 && /v8|EvaluateScript|FunctionCall|Compile/u.test(event.name)) {
      const short = shortUrl(url);
      byScript.set(short, (byScript.get(short) ?? 0) + event.dur);
    }
  }
  return { eventCount: events.length, topEvents: top(byName, 25), topScripts: top(byScript, 25) };
}

// Self time per function and per script from a DevTools CPU profile.
async function cpuProfileSummary(profilePath) {
  const profile = JSON.parse(await readFile(profilePath, "utf8"));
  const samples = profile.samples ?? [];
  const deltas = profile.timeDeltas ?? [];
  const selfUs = new Map();
  for (let index = 0; index < samples.length; index += 1) {
    const next = deltas[index + 1] ?? 0;
    selfUs.set(samples[index], (selfUs.get(samples[index]) ?? 0) + Math.max(0, next));
  }
  const byFunction = new Map();
  const byScript = new Map();
  for (const node of profile.nodes ?? []) {
    const us = selfUs.get(node.id) ?? 0;
    if (us === 0) continue;
    const url = node.callFrame?.url ? shortUrl(node.callFrame.url) : "(native)";
    const fn = `${node.callFrame?.functionName || "(anonymous)"} ${url}`;
    byFunction.set(fn, (byFunction.get(fn) ?? 0) + us);
    byScript.set(url, (byScript.get(url) ?? 0) + us);
  }
  return {
    durationMs: Math.round(((profile.endTime ?? 0) - (profile.startTime ?? 0)) / 1000),
    sampleCount: samples.length,
    topSelfScripts: top(byScript, 20),
    topSelfFunctions: top(byFunction, 25),
  };
}

await mkdir(output, { recursive: true });
const report = {
  executablePath,
  runs,
  settleMs,
  startedAt: new Date().toISOString(),
  note: "First launch = fresh isolated profile; the OS file cache is not purged. Relaunch = same profile again, after the welcome screen was completed.",
  firstLaunch: [],
  relaunch: [],
  failures: [],
};
for (let index = 0; index < runs; index += 1) {
  const home = await mkdtemp(join(tmpdir(), "orvlet-metrics-home-"));
  try {
    report.firstLaunch.push(await launchOnce(home, `first-${index + 1}`, { completeWelcome: true }));
    report.relaunch.push(await launchOnce(home, `relaunch-${index + 1}`));
  } catch (error) {
    report.failures.push(`run ${index + 1}: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
  console.log(`run ${index + 1}/${runs} done`);
}
report.summary = { firstLaunch: summarize(report.firstLaunch), relaunch: summarize(report.relaunch) };
if (withTrace) {
  const home = await mkdtemp(join(tmpdir(), "orvlet-metrics-trace-home-"));
  const trace = { tracePath: join(home, "startup-trace.json"), cpuProfilePath: join(home, "renderer.cpuprofile") };
  try {
    const sample = await launchOnce(home, "trace", { trace });
    const summary = await traceSummary(trace.tracePath).catch((error) => ({ error: String(error) }));
    const rendererCpu = await cpuProfileSummary(trace.cpuProfilePath).catch((error) => ({ error: String(error) }));
    delete sample.memoryAfterSettle.processes;
    delete sample.memoryAfterSettle.electronMetrics;
    await writeFile(
      join(output, "startup-trace-summary.json"),
      `${JSON.stringify({ sample, trace: summary, rendererCpu }, null, 2)}\n`,
    );
  } catch (error) {
    report.failures.push(`trace: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}
report.finishedAt = new Date().toISOString();
await writeFile(join(output, "startup-memory.json"), `${JSON.stringify(report, null, 2)}\n`);
console.log(JSON.stringify(report.summary, null, 2));
if (report.failures.length > 0) {
  console.error(report.failures.join("\n"));
  process.exitCode = 1;
}
