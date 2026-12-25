import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { startFoundationModelsProcess } from "../packages/desktop/src/main/foundationModelsProcess.ts";

async function fixture(t, behavior, options = {}) {
  const directory = await mkdtemp(join(tmpdir(), "orvlet-foundation-process-"));
  const pidPath = join(directory, "pid");
  t.after(() => rm(directory, { recursive: true, force: true }));
  const warnings = [];
  const startup = startFoundationModelsProcess({
    executablePath: process.execPath,
    args: ["--input-type=module", "-e", `
      import { writeFileSync } from 'node:fs';
      writeFileSync(process.argv[1], String(process.pid));
      setInterval(() => {}, 1000);
      ${behavior}
    `, pidPath],
    logger: { warn: message => warnings.push(message) },
    startTimeoutMs: 5_000,
    forceKillDelayMs: 50,
    stopTimeoutMs: 2_000,
    ...options,
  });
  let pid;
  for (let attempt = 0; attempt < 200; attempt++) {
    try { pid = Number(await readFile(pidPath, "utf8")); break; }
    catch (error) { if (error.code !== "ENOENT") throw error; }
    await delay(10);
  }
  assert.ok(pid > 0, "The owned subprocess must start before its lifecycle is tested");
  t.after(async () => {
    const handle = await startup;
    await handle?.stop();
  });
  return { pid, startup, warnings };
}

function assertExited(pid) {
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
}

test("readiness split across stdout chunks is recognized and stop waits for exit", async t => {
  const { pid, startup } = await fixture(t,
    `process.stdout.write('listen'); setTimeout(() => process.stdout.write('ing on loopback\\n'), 25);`);
  const handle = await startup;
  assert.ok(handle);
  const firstStop = handle.stop();
  assert.equal(handle.stop(), firstStop, "Concurrent stops share one termination promise");
  await firstStop;
  assertExited(pid);
});

test("canceling startup terminates a helper that never announced readiness", async t => {
  const controller = new AbortController();
  const { pid, startup } = await fixture(t, "", { signal: controller.signal });
  controller.abort();
  assert.equal(await startup, null);
  assertExited(pid);
});

test("startup timeout forcibly terminates an unready helper that ignores SIGTERM", async t => {
  const { pid, startup } = await fixture(t,
    `process.on('SIGTERM', () => {});`, { startTimeoutMs: 500 });
  assert.equal(await startup, null);
  assertExited(pid);
});

test("canceling after readiness escalates termination when SIGTERM is ignored", async t => {
  const controller = new AbortController();
  const { pid, startup } = await fixture(t,
    `process.on('SIGTERM', () => {}); process.stdout.write('listening on loopback\\n');`,
    { signal: controller.signal });
  const handle = await startup;
  assert.ok(handle);
  controller.abort();
  await handle.stop();
  assertExited(pid);
});

test("a missing executable fails without reporting a running helper", async () => {
  const warnings = [];
  const handle = await startFoundationModelsProcess({
    executablePath: join(tmpdir(), "orvlet-foundation-missing-executable"),
    args: [],
    logger: { warn: message => warnings.push(message) },
  });
  assert.equal(handle, null);
  assert.ok(warnings.some(message => message.includes("failed to start")));
});

test("an already canceled startup never spawns a helper", async () => {
  const handle = await startFoundationModelsProcess({
    executablePath: "unreachable-executable",
    args: [],
    signal: AbortSignal.abort(),
    logger: { warn: () => assert.fail("No subprocess should be started") },
  });
  assert.equal(handle, null);
});
