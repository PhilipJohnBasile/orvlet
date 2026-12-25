// Row 2203: the run-awake wrapper owns and reaps the child's whole process tree.
// Run with: node --test tests/runner-reap.row2203.test.mjs
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  descendantPids,
  parseProcessTable,
  processGroupsOf,
  resolveReapGraceMs,
  resolveReapPollMs,
} from "../scripts/run-awake.mjs";

const WRAPPER = fileURLToPath(new URL("../scripts/run-awake.mjs", import.meta.url));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForFile(path, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const text = await readFile(path, "utf8");
      if (text.trim()) return text.trim();
    } catch {
      // not yet
    }
    await sleep(50);
  }
  throw new Error(`timed out waiting for ${path}`);
}

function runWrapper(args, env = {}) {
  const child = spawn("/usr/bin/env", ["node", WRAPPER, "--", ...args], {
    env: { ...process.env, ORVLET_RUN_AWAKE_GRACE_MS: "600", ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => (stdout += chunk));
  child.stderr.on("data", (chunk) => (stderr += chunk));
  const exited = new Promise((resolve) => {
    child.once("exit", (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
  return { child, exited };
}

test("process-table parsing, descendant walk and group collection", () => {
  const rows = parseProcessTable("  10 1 10\n11 10 10\n12 11 99\n13 1 13\nnoise\n");
  assert.deepEqual(rows.length, 4);
  assert.deepEqual([...descendantPids(rows, [10])].sort((a, b) => a - b), [11, 12]);
  assert.deepEqual([...processGroupsOf(rows, [10, 11, 12])].sort((a, b) => a - b), [10, 99]);
});

test("grace and poll resolve from env with sane floors", () => {
  assert.equal(resolveReapGraceMs({}), 3000);
  assert.equal(resolveReapGraceMs({ ORVLET_RUN_AWAKE_GRACE_MS: "250" }), 250);
  assert.equal(resolveReapGraceMs({ ORVLET_RUN_AWAKE_GRACE_MS: "-5" }), 3000);
  assert.equal(resolveReapPollMs({ ORVLET_RUN_AWAKE_POLL_MS: "10" }), 250);
  assert.equal(resolveReapPollMs({ ORVLET_RUN_AWAKE_POLL_MS: "100" }), 100);
});

// node:test treats any skip value other than false (null included) as "skip".
const posixOnly = process.platform === "win32" ? "POSIX only" : false;

test("SIGINT to the wrapper reaps a same-group grandchild", { skip: posixOnly }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-reap-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const pidFile = join(dir, "grandchild.pid");
  const script = `/bin/sleep 60 & echo $! > ${pidFile}; wait`;
  const { child, exited } = runWrapper(["/bin/sh", "-c", script]);
  const grandchildPid = Number(await waitForFile(pidFile));
  assert.ok(isAlive(grandchildPid), "grandchild runs before the signal");
  child.kill("SIGINT");
  const result = await exited;
  // The reap ends the child with SIGTERM; that is the wrapper's own action, so the wrapper
  // must still report the signal it received (128 + 2), not the child's 143.
  assert.equal(result.code, 130);
  assert.equal(result.signal, null);
  await sleep(150);
  assert.equal(isAlive(grandchildPid), false, "grandchild is reaped");
});

test("SIGTERM to the wrapper reaps a same-group grandchild", { skip: posixOnly }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-reap-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const pidFile = join(dir, "grandchild.pid");
  const script = `/bin/sleep 60 & echo $! > ${pidFile}; wait`;
  const { child, exited } = runWrapper(["/bin/sh", "-c", script]);
  const grandchildPid = Number(await waitForFile(pidFile));
  assert.ok(isAlive(grandchildPid), "grandchild runs before the signal");
  child.kill("SIGTERM");
  const result = await exited;
  assert.equal(result.code, 143);
  await sleep(150);
  assert.equal(isAlive(grandchildPid), false, "grandchild is reaped");
});

test("a root that exits at once still gets its own-group grandchild reaped", { skip: posixOnly }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-reap-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const pidFile = join(dir, "grandchild.pid");
  // The root spawns a detached (own process group) sleeper, records its pid, lingers long
  // enough for one wrapper poll to record the group, then exits cleanly.
  const spawner =
    "const {spawn}=require('child_process');" +
    "const c=spawn('/bin/sleep',['60'],{detached:true,stdio:'ignore'});" +
    `require('fs').writeFileSync(${JSON.stringify(pidFile)},String(c.pid));` +
    "c.unref(); setTimeout(()=>process.exit(3), 900);";
  const { exited } = runWrapper(["node", "-e", spawner]);
  const grandchildPid = Number(await waitForFile(pidFile));
  const result = await exited;
  assert.equal(result.code, 3, "the root's exit code is preserved");
  await sleep(150);
  assert.equal(isAlive(grandchildPid), false, "the orphaned own-group grandchild is reaped");
});

test("a TERM-ignoring grandchild is force-killed after the grace period", { skip: posixOnly }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-reap-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const pidFile = join(dir, "grandchild.pid");
  const trapper =
    "process.on('SIGTERM',()=>{});" +
    `require('fs').writeFileSync(${JSON.stringify(pidFile)},String(process.pid));` +
    "setInterval(()=>{},1000);";
  const { child, exited } = runWrapper(["node", "-e", trapper]);
  const grandchildPid = Number(await waitForFile(pidFile));
  const started = Date.now();
  child.kill("SIGTERM");
  const result = await exited;
  const elapsed = Date.now() - started;
  assert.equal(result.code, 143);
  assert.ok(elapsed >= 550, `grace was honoured before SIGKILL (${elapsed} ms)`);
  await sleep(150);
  assert.equal(isAlive(grandchildPid), false, "the trapper is force-killed");
});
