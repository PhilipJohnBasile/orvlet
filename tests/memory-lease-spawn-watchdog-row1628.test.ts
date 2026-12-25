// Row 1628 (specs/unified-memory-lease-broker.md, specs/process-lifecycle.md): an engine the broker
// starts from a user-supplied start command runs in its own process group behind the parent-death
// watchdog, like every other engine Main spawns, and Stop signals that group.
//
// Run with: pnpm exec tsx --test tests/memory-lease-spawn-watchdog-row1628.test.ts
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import test from "node:test";
import { PARENT_DEATH_WATCHDOG_FD, PARENT_DEATH_WATCHDOG_NAME } from "../packages/shared/src/parent-death-watchdog.js";
import { spawnEngine } from "../packages/desktop/src/main/memoryLease/memoryLeaseSpawn.js";

test("the start command is wrapped in the parent-death watchdog, detached, with the fd 3 pipe and no shell", () => {
  const calls: { file: string; args: readonly string[]; options: Record<string, unknown> }[] = [];
  const pipe = { unrefCalls: 0, destroyed: false, unref() { this.unrefCalls += 1; }, destroy() { this.destroyed = true; } };
  const child = Object.assign(new EventEmitter(), { pid: 4242, exitCode: null, signalCode: null, stdio: [null, null, null, pipe] });
  const fakeSpawn = ((file: string, args: readonly string[], options: Record<string, unknown>) => {
    calls.push({ file, args, options });
    return child;
  }) as unknown as typeof spawn;

  const engine = spawnEngine(["/usr/local/bin/llama-server", "--port", "8080"], fakeSpawn);

  assert.equal(engine.pid, 4242);
  assert.equal(calls.length, 1);
  const call = calls[0]!;
  assert.equal(call.file, "/bin/sh");
  assert.equal(call.args[0], "-c");
  assert.match(String(call.args[1]), /exec "\$@"/u);
  assert.deepEqual(call.args.slice(2), [PARENT_DEATH_WATCHDOG_NAME, "/usr/local/bin/llama-server", "--port", "8080"]);
  assert.equal(call.options.detached, true);
  assert.equal(call.options.shell, false);
  const stdio = call.options.stdio as unknown[];
  assert.deepEqual(stdio.slice(0, 3), ["ignore", "ignore", "ignore"]);
  assert.equal(stdio[PARENT_DEATH_WATCHDOG_FD], "pipe");
  assert.equal(pipe.unrefCalls, 1, "the parent's end does not hold Main's event loop");
  child.emit("exit", 0, null);
  assert.equal(pipe.destroyed, true, "the pipe closes when the engine exits");
});

test("an empty start command is refused before anything is spawned", () => {
  let spawned = false;
  const fakeSpawn = (() => {
    spawned = true;
    throw new Error("unreachable");
  }) as unknown as typeof spawn;
  assert.throws(() => spawnEngine([], fakeSpawn), /empty/u);
  assert.equal(spawned, false);
});

test("a real start command runs as its own process-group leader on the spawned pid, and SIGTERM ends the group", { skip: process.platform === "win32" }, async () => {
  const engine = spawnEngine(["/bin/sleep", "30"]);
  const exited = new Promise<void>((resolve) => engine.onExit(resolve));
  try {
    // Give the wrapper a moment to exec the command.
    let command = "";
    for (let attempt = 0; attempt < 50 && !command.includes("sleep"); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      command = execFileSync("ps", ["-o", "command=", "-p", String(engine.pid)], { encoding: "utf8" }).trim();
    }
    assert.match(command, /sleep 30/u, "the watchdog execs the command on the spawned pid");
    const group = execFileSync("ps", ["-o", "pgid=", "-p", String(engine.pid)], { encoding: "utf8" }).trim();
    assert.equal(Number(group), engine.pid, "the engine leads its own process group");
    assert.equal(engine.signal("SIGTERM"), true);
    await exited;
    assert.equal(engine.signal("SIGTERM"), false, "an exited engine is not signalled again");
  } finally {
    try {
      process.kill(-engine.pid, "SIGKILL");
    } catch {
      // Already gone.
    }
  }
});


test("an exit observed before admission subscribes is replayed to late observers", async () => {
  const child = Object.assign(new EventEmitter(), { pid: 4242, exitCode: 0, signalCode: null, stdio: [] });
  const engine = spawnEngine(["/fixture/engine"], (() => child) as unknown as typeof spawn);
  let observed = false;
  engine.onExit(() => { observed = true; });
  await Promise.resolve();
  assert.equal(observed, true);
});
