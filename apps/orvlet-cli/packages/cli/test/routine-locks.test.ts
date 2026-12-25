// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/routine-locks.test.ts
// specs/remote-scheduled-routines.md, "Locks" and "cron install": locks hold a process id and its
// start time, a dead or reused-pid lock is taken over atomically by exactly one taker, and the
// crontab line is escaped and recognized only by its exact marker.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  EMPTY_LOCK_GRACE_MS,
  acquireLock,
  lockHeld,
  parseElapsed,
  processStartTime,
  putBack,
} from "../src/environments/routine-locks.ts";
import { cronLineFor, isRoutinesCronLine } from "../src/environments/routines-cron.ts";

async function scratch() {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-locks-"));
  return { lock: join(dir, "run.lock"), cleanup: () => rm(dir, { recursive: true, force: true }) };
}

async function deadPid(): Promise<number> {
  const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
  await once(child, "exit");
  return child.pid!;
}

test("etime parsing", () => {
  assert.equal(parseElapsed("  05:07\n"), 307_000);
  assert.equal(parseElapsed("01:00:00"), 3_600_000);
  assert.equal(parseElapsed("2-03:04:05"), ((2 * 24 + 3) * 3600 + 4 * 60 + 5) * 1000);
  assert.equal(parseElapsed("soon"), undefined);
});

test("a held lock is refused, released on request, and records pid and start time", async () => {
  const { lock, cleanup } = await scratch();
  try {
    const release = await acquireLock(lock);
    assert.ok(release);
    const holder = JSON.parse(await readFile(lock, "utf8")) as { pid: number; startedAt: number };
    assert.equal(holder.pid, process.pid);
    assert.ok(Math.abs(holder.startedAt - processStartTime()) < 2_000);
    assert.equal(await lockHeld(lock), true);
    assert.equal(await acquireLock(lock), undefined);
    await release();
    assert.equal(await lockHeld(lock), false);
  } finally {
    await cleanup();
  }
});

test("dead, reused-pid and old plain-pid locks are taken over", async () => {
  const { lock, cleanup } = await scratch();
  try {
    await writeFile(lock, JSON.stringify({ pid: await deadPid(), startedAt: Date.now() - 10_000 }));
    assert.equal(await lockHeld(lock), false);
    let release = await acquireLock(lock);
    assert.ok(release, "a dead holder's lock is taken over");
    await release();
    // A live process id whose start time does not match: the id was reused.
    await writeFile(lock, JSON.stringify({ pid: process.pid, startedAt: processStartTime() - 3_600_000 }));
    assert.equal(await lockHeld(lock), false);
    release = await acquireLock(lock);
    assert.ok(release, "a reused process id does not keep a dead lock");
    await release();
    await writeFile(lock, String(process.pid));
    release = await acquireLock(lock);
    assert.ok(release, "an old plain-pid lock is not a live holder");
    await release();
  } finally {
    await cleanup();
  }
});

test("two takers of the same dead lock: exactly one wins", async () => {
  const { lock, cleanup } = await scratch();
  try {
    for (let round = 0; round < 10; round += 1) {
      await writeFile(lock, JSON.stringify({ pid: await deadPid(), startedAt: 1 }));
      const results = await Promise.all([acquireLock(lock), acquireLock(lock), acquireLock(lock)]);
      const winners = results.filter(Boolean);
      assert.equal(winners.length, 1, `round ${round}`);
      assert.equal(await lockHeld(lock), true);
      await winners[0]!();
    }
  } finally {
    await cleanup();
  }
});

test("many concurrent takers of a dead lock, across rounds: exactly one holds it each time", async () => {
  const { lock, cleanup } = await scratch();
  try {
    for (let round = 0; round < 20; round += 1) {
      await writeFile(lock, round % 2 === 0 ? JSON.stringify({ pid: await deadPid(), startedAt: 1 }) : "12345");
      const results = await Promise.all(Array.from({ length: 6 }, () => acquireLock(lock)));
      assert.equal(results.filter(Boolean).length, 1, `round ${round}`);
      assert.equal(existsSync(`${lock}.takeover`), false, "the takeover mutex is released");
      await results.find(Boolean)!();
      assert.equal(existsSync(lock), false, "released");
    }
  } finally {
    await cleanup();
  }
});

test("an empty lock is live for a few seconds, then stale", async () => {
  const { lock, cleanup } = await scratch();
  try {
    await writeFile(lock, "");
    assert.equal(await acquireLock(lock), undefined, "a fresh empty lock may still be written");
    const old = new Date(Date.now() - EMPTY_LOCK_GRACE_MS - 2_000);
    await utimes(lock, old, old);
    const release = await acquireLock(lock);
    assert.ok(release, "an old empty lock is taken over");
    await release();
  } finally {
    await cleanup();
  }
});

test("a dead takeover mutex is removed; a live one makes the taker back off", async () => {
  const { lock, cleanup } = await scratch();
  try {
    await writeFile(lock, JSON.stringify({ pid: await deadPid(), startedAt: 1 }));
    await writeFile(`${lock}.takeover`, JSON.stringify({ pid: await deadPid(), startedAt: 1 }));
    const release = await acquireLock(lock);
    assert.ok(release, "a taker that died while taking over does not block forever");
    await release();
    await writeFile(lock, JSON.stringify({ pid: await deadPid(), startedAt: 1 }));
    await writeFile(`${lock}.takeover`, JSON.stringify({ pid: process.pid, startedAt: processStartTime() }));
    assert.equal(await acquireLock(lock), undefined, "someone else is taking it over");
  } finally {
    await cleanup();
  }
});

test("a lock moved aside by mistake never goes back over a newer lock", async () => {
  const { lock, cleanup } = await scratch();
  try {
    const aside = `${lock}.stale-test`;
    await writeFile(aside, "moved");
    await writeFile(lock, "newer");
    assert.equal(await putBack(aside, lock), false);
    assert.equal(await readFile(lock, "utf8"), "newer");
    assert.equal(existsSync(aside), false);
    await rm(lock);
    await writeFile(aside, "moved");
    assert.equal(await putBack(aside, lock), true);
    assert.equal(await readFile(lock, "utf8"), "moved");
  } finally {
    await cleanup();
  }
});

test("the crontab line refuses line breaks and bad variable names", () => {
  const base = { file: "/opt/node", prefixArgs: ["/opt/orvlet.cjs"], env: {} };
  assert.throws(() => cronLineFor({ ...base, file: "/opt/no\nde" }), /contains a line break/u);
  assert.throws(() => cronLineFor({ ...base, prefixArgs: ["/opt/a\r.cjs"] }), /contains a line break/u);
  assert.throws(() => cronLineFor({ ...base, env: { ORVLET_HOME: "/x\n* * * * * evil" } }), /contains a line break/u);
  assert.throws(() => cronLineFor({ ...base, env: { "A B": "x" } }), /is not a variable name/u);
  assert.match(cronLineFor({ ...base, env: { ORVLET_HOME: "/x y" } }), /^\* \* \* \* \* ORVLET_HOME='\/x y' '\/opt\/node'/u);
});

test("the crontab line escapes % and only an exact marker line is ours", () => {
  const line = cronLineFor({ file: "/opt/100%/node", prefixArgs: ["/opt/orvlet.cjs"], env: {} });
  assert.equal(line, "* * * * * '/opt/100\\%/node' '/opt/orvlet.cjs' routines tick >/dev/null 2>&1 # orvlet-routines");
  assert.equal(isRoutinesCronLine(line), true);
  assert.equal(isRoutinesCronLine("0 1 * * * /usr/bin/true # orvlet-routines notes"), false);
  assert.equal(isRoutinesCronLine("0 1 * * * echo '# orvlet-routines is great'"), false);
});

// A crontab that exits without reading its input (Linux cron's `crontab -l` with no crontab yet,
// or a refused `crontab -`) must not end `routines cron install` with an unhandled EPIPE.
test("cron install survives a crontab that exits without reading its input", async () => {
  const { chmod, mkdir } = await import("node:fs/promises");
  const { PassThrough } = await import("node:stream");
  const { cronCommand } = await import("../src/environments/routines-cron.ts");
  const { routinePaths } = await import("../src/environments/routines-store.ts");
  const home = await mkdtemp(join(tmpdir(), "orvlet-cron-epipe-"));
  try {
    const bin = join(home, "bin");
    await mkdir(bin);
    // `-l`: records whether it was handed an input pipe, prints 2 MB of existing lines (more than
    // a pipe buffer, so the rewrite cannot fit) and exits. `-`: refuses at once without reading.
    await writeFile(
      join(bin, "crontab"),
      [
        "#!/bin/sh",
        `if [ "$1" = "-l" ]; then`,
        `  if [ -p /dev/stdin ]; then echo pipe > "${join(home, "list-stdin")}"; else echo none > "${join(home, "list-stdin")}"; fi`,
        "  awk 'BEGIN { for (i = 0; i < 40000; i++) printf \"0 1 * * * /usr/bin/true %050d\\n\", i }'",
        "  exit 0",
        "fi",
        "echo 'crontab: refused for this test' >&2",
        "exit 1",
        "",
      ].join("\n"),
    );
    await chmod(join(bin, "crontab"), 0o755);
    const env = { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH ?? ""}` };
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    let errText = "";
    stderr.on("data", (chunk: Buffer) => (errText += chunk.toString("utf8")));
    const code = await cronCommand({ env, stdout, stderr }, routinePaths(env), ["install"]);
    assert.equal(code, 1);
    assert.match(errText, /^crontab failed: crontab: refused for this test$/mu);
    assert.equal((await readFile(join(home, "list-stdin"), "utf8")).trim(), "none", "crontab -l gets no input pipe");
    assert.equal(existsSync(routinePaths(env).cronLock), false, "the cron lock is released");
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
