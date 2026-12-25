#!/usr/bin/env node
// Batch runner for real-app fixtures (specs/fixture-queue.md). Usage:
//   node scripts/run-fixture-queue.mjs submit --worktree W --fixture F [--out DIR] [--timeout S] [--env K=V]… [--no-build]
//   lane.sh app <worker> -- node scripts/run-fixture-queue.mjs run
import { spawn, spawnSync } from "node:child_process";
import { createWriteStream } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, readdir, rename, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const root = [
  process.env.FIXTURE_QUEUE_DIR,
  join(tmpdir(), "orvlet-fixtures-queue"),
].find((folder) => folder !== undefined);
const pending = join(root, "pending");
const done = join(root, "done");
const running = join(root, "running");

function git(worktree, args) {
  return spawnSync("git", ["-C", worktree, ...args], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 }).stdout ?? "";
}

/** Files a fixture wrote when its launch or run failed, so the result names its diagnostics. */
export async function listDiagnostics(directory) {
  const names = await readdir(directory).catch(() => []);
  const matched = names.filter((name) => /^(?:main-window-timeout-\d+\.png|startup-failure\.(?:png|json)|failure\.png)$/u.test(name));
  const diagnostics = [];
  for (const name of matched.sort()) {
    const info = await stat(join(directory, name)).catch(() => null);
    if (info?.isFile()) diagnostics.push({ name, bytes: info.size });
  }
  return diagnostics;
}

export function buildStamp(worktree) {
  const hash = createHash("sha256");
  hash.update(git(worktree, ["rev-parse", "HEAD"]));
  hash.update(git(worktree, ["diff", "HEAD", "--", "packages", "apps", "scripts"]));
  for (const file of git(worktree, ["ls-files", "--others", "--exclude-standard", "--", "packages", "apps"]).split("\n").filter(Boolean)) {
    hash.update(file);
    try {
      hash.update(spawnSync("cat", [join(worktree, file)], { maxBuffer: 64 * 1024 * 1024 }).stdout ?? "");
    } catch {}
  }
  return hash.digest("hex");
}

function runLogged(command, args, options, logPath, timeoutSec) {
  return new Promise((resolveRun) => {
    const log = createWriteStream(logPath, { flags: "a" });
    const child = spawn(command, args, { ...options, stdio: ["ignore", "pipe", "pipe"], detached: true });
    child.stdout.pipe(log, { end: false });
    child.stderr.pipe(log, { end: false });
    let timedOut = false;
    // Fixture apps can leave their process group or be re-parented to launchd (a renamed-title app and its helpers
    // survived a timeout for 19 minutes on 2026-11-09), so remember every descendant seen and kill the survivors at the end.
    // pid -> executable path when first seen; a survivor is killed only if the pid still runs the same executable,
    // so a pid the system reused for an unrelated process is never touched.
    const seen = new Map();
    const commOf = (pid) => (spawnSync("ps", ["-o", "comm=", "-p", String(pid)], { encoding: "utf8" }).stdout ?? "").trim();
    const snapshot = () => {
      const table = spawnSync("ps", ["-axo", "pid=,ppid=,comm="], { encoding: "utf8" }).stdout ?? "";
      const children = new Map();
      const comms = new Map();
      for (const line of table.split("\n")) {
        const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
        if (!match) continue;
        const pid = Number(match[1]);
        const ppid = Number(match[2]);
        comms.set(pid, match[3].trim());
        children.set(ppid, [...(children.get(ppid) ?? []), pid]);
      }
      const stack = [child.pid];
      while (stack.length > 0) {
        const pid = stack.pop();
        for (const kid of children.get(pid) ?? []) if (!seen.has(kid)) { seen.set(kid, comms.get(kid) ?? ""); stack.push(kid); }
      }
    };
    const watcher = setInterval(snapshot, 3000);
    const killSurvivors = () => {
      for (const [pid, comm] of seen) {
        if (comm && commOf(pid) === comm) { try { process.kill(pid, "SIGKILL"); } catch {} }
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      snapshot();
      try { process.kill(-child.pid, "SIGKILL"); } catch {}
      killSurvivors();
    }, timeoutSec * 1000);
    // The child's stdio can stay open in an app helper or a detached model server it started, so a
    // "close" event may never arrive even though the fixture process is gone (rows 2703/2098 runs
    // hung the queue this way on 2026-11-13). The fixture's own exit is the truthful end; close is
    // kept as a fallback for the reverse ordering.
    let settled = false;
    const done = (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearInterval(watcher);
      killSurvivors();
      log.end();
      resolveRun({ exitCode: code, timedOut });
    };
    child.on("exit", (code) => done(code));
    child.on("close", (code) => done(code));
  });
}

/** A runner that was killed leaves its claimed request in running/; with no other runner alive those go back to pending/. */
async function requeueOrphans() {
  await mkdir(running, { recursive: true });
  const others = spawnSync("pgrep", ["-f", "^node .*run-fixture-queue.mjs run"], { encoding: "utf8" })
    .stdout.split("\n")
    .filter((pid) => pid && Number(pid) !== process.pid);
  if (others.length > 0) return;
  for (const name of await readdir(running)) {
    if (!name.endsWith(".json")) continue;
    await rename(join(running, name), join(pending, name)).catch(() => {});
    console.log(`requeued orphaned request ${name}`);
  }
}

/** True when lane.sh has a live exclusive waiter (`<coord>/waiting/<worker>.<pid>` files whose process is alive). */
async function exclusiveWaiting() {
  const waiting = join(root, "..", "waiting");
  const names = await readdir(waiting).catch(() => []);
  return names.some((name) => {
    const pid = Number(name.slice(name.lastIndexOf(".") + 1));
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  });
}

async function runQueue() {
  await mkdir(pending, { recursive: true });
  await mkdir(done, { recursive: true });
  await requeueOrphans();
  const stamps = new Map();
  let ran = 0;
  for (;;) {
    const names = (await readdir(pending)).filter((n) => n.endsWith(".json")).sort();
    if (names.length === 0) break;
    // Yield the app slot after each request while an exclusive lane run is waiting, so one runner does not hold the
    // slot for the whole queue and starve exclusive runs and the builds queued behind them (2026-11-09).
    if (ran > 0 && (await exclusiveWaiting())) break;
    // Skip a request while an identical one (same worktree, fixture and env) is already running: the code under test is the
    // same, so a second copy only doubles the load (2026-11-09: two document-parser runs downloaded the same model at once).
    const runningKeys = new Set();
    for (const other of (await readdir(running).catch(() => [])).filter((n) => n.endsWith(".json"))) {
      try {
        const r = JSON.parse(await readFile(join(running, other), "utf8"));
        runningKeys.add(JSON.stringify([r.worktree, r.fixture, r.env ?? {}]));
      } catch {}
    }
    let name;
    for (const candidate of names) {
      try {
        const r = JSON.parse(await readFile(join(pending, candidate), "utf8"));
        if (runningKeys.has(JSON.stringify([r.worktree, r.fixture, r.env ?? {}]))) continue;
      } catch {}
      name = candidate;
      break;
    }
    if (!name) break;
    const id = basename(name, ".json");
    // Claim by renaming into running/: when two runners overlap only one wins a request.
    await mkdir(running, { recursive: true });
    try {
      await rename(join(pending, name), join(running, name));
    } catch {
      continue;
    }
    const request = JSON.parse(await readFile(join(running, name), "utf8"));
    const logPath = join(done, `${id}.log`);
    const result = { id, fixture: request.fixture, worktree: request.worktree, startedAt: new Date().toISOString() };
    const started = Date.now();
    try {
      if (!existsSync(join(request.worktree, request.fixture))) throw new Error(`fixture not found: ${request.fixture}`);
      let buildReused = true;
      if (request.build !== false) {
        const stamp = buildStamp(request.worktree);
        const stampFile = join(request.worktree, ".fixture-queue-build-stamp");
        const known = stamps.get(request.worktree) ?? (existsSync(stampFile) ? (await readFile(stampFile, "utf8")).trim() : "");
        if (known !== stamp) {
          buildReused = false;
          const built = await runLogged("pnpm", ["build:bootstrap"], { cwd: request.worktree, env: process.env }, logPath, 1800);
          if (built.exitCode !== 0) throw new Error(`build failed (exit ${built.exitCode}${built.timedOut ? ", timed out" : ""})`);
          // build:bootstrap does not rebuild the agent CLI the development app launches; a stale one stops start-up
          // at "Startup preparation failed" and the fixture times out waiting for the main window.
          const agent = await runLogged("node", ["scripts/build-desktop-agent-cli.mjs"], { cwd: request.worktree, env: process.env }, logPath, 1800);
          if (agent.exitCode !== 0) throw new Error(`agent build failed (exit ${agent.exitCode}${agent.timedOut ? ", timed out" : ""})`);
          await writeFile(stampFile, stamp);
        }
        stamps.set(request.worktree, stamp);
      }
      result.buildReused = buildReused;
      // pnpm installs can leave node_modules/electron without its binary (see ensure-electron-binary.mjs);
      // restore it offline from the local cache so the fixture does not fail before the app starts.
      const electron = await runLogged("node", ["scripts/ensure-electron-binary.mjs"], { cwd: request.worktree, env: process.env }, logPath, 300);
      if (electron.exitCode !== 0) throw new Error("Electron binary missing and could not be restored from the local cache");
      await mkdir(request.outDir, { recursive: true });
      const outcome = await runLogged(
        "node",
        ["--import", "tsx", request.fixture],
        { cwd: request.worktree, env: { ...process.env, ...request.env, ORVLET_TEST_OUT_DIR: request.outDir } },
        logPath,
        request.timeoutSec ?? 900,
      );
      Object.assign(result, outcome, { passed: outcome.exitCode === 0 && !outcome.timedOut });
    } catch (error) {
      Object.assign(result, { passed: false, exitCode: null, error: error instanceof Error ? error.message : String(error) });
    }
    result.diagnostics = await listDiagnostics(request.outDir);
    result.durationSec = Math.round((Date.now() - started) / 1000);
    result.log = logPath;
    await writeFile(join(done, `${id}.json`), JSON.stringify(result, null, 2));
    await rename(join(running, name), join(done, `${id}.request.json`));
    ran += 1;
    console.log(`${result.passed ? "PASS" : "FAIL"} ${id} ${request.fixture} (${result.durationSec}s${result.buildReused ? ", build reused" : ""})`);
  }
  console.log(`fixture queue empty; ran ${ran}`);
}

async function submit(argv) {
  const opts = { env: {} };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === "--worktree") opts.worktree = resolve(argv[++i]);
    else if (flag === "--fixture") opts.fixture = argv[++i];
    else if (flag === "--out") opts.outDir = resolve(argv[++i]);
    else if (flag === "--timeout") opts.timeoutSec = Number(argv[++i]);
    else if (flag === "--env") { const [k, ...v] = argv[++i].split("="); opts.env[k] = v.join("="); }
    else if (flag === "--no-build") opts.build = false;
    else throw new Error(`unknown flag ${flag}`);
  }
  opts.worktree ??= process.cwd();
  if (!opts.fixture) throw new Error("--fixture is required");
  const id = `${new Date().toISOString().replace(/[-:.TZ]/g, "").slice(0, 14)}-${basename(opts.fixture).replace(/\.mjs$/, "")}-${randomUUID().slice(0, 6)}`;
  opts.outDir ??= join(opts.worktree, "docs/parity-workstreams/receipts", id);
  opts.timeoutSec ??= 900;
  await mkdir(pending, { recursive: true });
  await writeFile(join(pending, `${id}.json`), JSON.stringify(opts, null, 2));
  console.log(id);
}

const invokedDirectly = process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (invokedDirectly) {
  const [command, ...rest] = process.argv.slice(2);
  if (command === "run") await runQueue();
  else if (command === "submit") await submit(rest);
  else {
    console.error("usage: run-fixture-queue.mjs submit|run");
    process.exit(2);
  }
}
