// Row 2224: per-worktree port-block claims — sticky, reclaimable, never usurped.
// Run with: node --test tests/port-block.row2224.test.mjs
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  acquireRegistryLock,
  chooseBlockBase,
  claimBlock,
  listBlocks,
  partitionClaims,
  releaseBlock,
  releaseRegistryLock,
} from "../scripts/port-block.mjs";

const exec = promisify(execFile);
const CLI = fileURLToPath(new URL("../scripts/port-block.mjs", import.meta.url));
const ALIVE_PID = process.pid;
const DEAD_PID = 2_147_483_646;

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-ports-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const worktreeA = join(dir, "wt-a");
  const worktreeB = join(dir, "wt-b");
  const worktreeC = join(dir, "wt-c");
  for (const wt of [worktreeA, worktreeB, worktreeC]) await mkdir(wt);
  return { dir, registryPath: join(dir, "registry.json"), worktreeA, worktreeB, worktreeC };
}

test("claim allocation skips overlaps and partition keeps only live claims", () => {
  const entries = [
    { worktree: "/a", base: 41000, size: 16, pid: 11 },
    { worktree: "/b", base: 41016, size: 16, pid: 12 },
    { worktree: "/c", base: 41032, size: 16, pid: 13 },
  ];
  const { live, reclaimable } = partitionClaims(entries, {
    pathExists: (path) => path !== "/b",
    pidAlive: (pid) => pid !== 13,
  });
  assert.deepEqual(live.map((e) => e.worktree), ["/a"]);
  assert.deepEqual(reclaimable.map((e) => e.worktree), ["/b", "/c"]);
  assert.equal(chooseBlockBase(entries, { size: 16 }), 41048);
  assert.equal(chooseBlockBase([], { size: 16 }), 41000);
});

test("two worktrees get distinct blocks and re-claims are sticky", async (t) => {
  const { registryPath, worktreeA, worktreeB } = await fixture(t);
  const a1 = claimBlock({ registryPath, worktree: worktreeA, size: 16, pid: ALIVE_PID });
  const b1 = claimBlock({ registryPath, worktree: worktreeB, size: 16, pid: ALIVE_PID });
  assert.equal(a1.entry.base, 41000);
  assert.equal(b1.entry.base, 41016);
  const a2 = claimBlock({ registryPath, worktree: worktreeA, size: 16, pid: ALIVE_PID });
  assert.equal(a2.reused, true);
  assert.equal(a2.entry.base, 41000);
});

test("a live holder is never usurped; dead and gone claims are reclaimed", async (t) => {
  const { dir, registryPath, worktreeA, worktreeB, worktreeC } = await fixture(t);
  claimBlock({ registryPath, worktree: worktreeA, size: 16, pid: ALIVE_PID }); // 41000 live
  claimBlock({ registryPath, worktree: worktreeB, size: 16, pid: DEAD_PID }); // 41016 dead holder
  const gone = join(dir, "wt-gone");
  await mkdir(gone);
  claimBlock({ registryPath, worktree: gone, size: 16, pid: ALIVE_PID }); // 41032
  await rm(gone, { recursive: true, force: true });

  const c = claimBlock({ registryPath, worktree: worktreeC, size: 16, pid: ALIVE_PID });
  assert.equal(c.entry.base, 41016, "the dead holder's block is reclaimed first");
  const a = claimBlock({ registryPath, worktree: worktreeA, size: 16, pid: ALIVE_PID });
  assert.equal(a.entry.base, 41000, "the live holder kept its block throughout");
  const listed = listBlocks({ registryPath });
  assert.equal(listed.some((entry) => entry.worktree.endsWith("wt-gone")), false);
});

test("release frees the block for the next claim", async (t) => {
  const { registryPath, worktreeA, worktreeB } = await fixture(t);
  claimBlock({ registryPath, worktree: worktreeA, size: 16, pid: ALIVE_PID });
  assert.equal(releaseBlock({ registryPath, worktree: worktreeA }), true);
  assert.equal(releaseBlock({ registryPath, worktree: worktreeA }), false);
  const b = claimBlock({ registryPath, worktree: worktreeB, size: 16, pid: ALIVE_PID });
  assert.equal(b.entry.base, 41000);
});

test("a freshly created lock with no readable owner is never broken", async (t) => {
  const { registryPath } = await fixture(t);
  const lockPath = `${registryPath}.lock`;
  writeFileSync(lockPath, "");
  // The old lockfile code read the empty file as pid 0 and broke the lock, letting two
  // claimants write the registry at once (lost claim). A fresh unreadable lock must be
  // treated as held, not stale.
  assert.throws(() => acquireRegistryLock(registryPath, { retries: 3 }), /could not acquire/);
  assert.equal(existsSync(lockPath), true);
});

test("a lock whose owner is dead is broken; a successor's lock is not released", async (t) => {
  const { registryPath } = await fixture(t);
  const lockPath = `${registryPath}.lock`;
  writeFileSync(lockPath, `${DEAD_PID}\n`);
  const held = acquireRegistryLock(registryPath, { retries: 3 });
  assert.equal(readFileSync(held, "utf8").trim(), String(process.pid));
  releaseRegistryLock(held);
  assert.equal(existsSync(lockPath), false);
  // A slow releaser must not delete a lock that another owner has since taken.
  writeFileSync(lockPath, `${DEAD_PID}\n`);
  releaseRegistryLock(lockPath);
  assert.equal(existsSync(lockPath), true);
});

test("concurrent CLI claims from parallel processes never collide", async (t) => {
  const { dir, registryPath } = await fixture(t);
  const worktrees = [];
  for (let i = 0; i < 6; i += 1) {
    const wt = join(dir, `par-${i}`);
    await mkdir(wt);
    worktrees.push(wt);
  }
  const results = await Promise.all(
    worktrees.map((wt) =>
      exec("/usr/bin/env", [
        "node",
        CLI,
        "claim",
        "--registry",
        registryPath,
        "--worktree",
        wt,
        "--pid",
        String(ALIVE_PID),
        "--json",
      ]).then(({ stdout }) => JSON.parse(stdout)),
    ),
  );
  const bases = new Set(results.map((entry) => entry.base));
  assert.equal(bases.size, 6, `six distinct bases, got ${[...bases].join(",")}`);
  assert.equal(existsSync(registryPath), true);
  const saved = JSON.parse(await readFile(registryPath, "utf8"));
  assert.equal(saved.claims.length, 6);
});

test("repeated contention does not lose a claim", async (t) => {
  const { dir } = await fixture(t);
  for (let round = 0; round < 4; round += 1) {
    const registryPath = join(dir, `contended-${round}.json`);
    const worktrees = [];
    for (let i = 0; i < 6; i += 1) {
      const wt = join(dir, `round-${round}-${i}`);
      await mkdir(wt);
      worktrees.push(wt);
    }
    const results = await Promise.all(
      worktrees.map((wt) =>
        exec("/usr/bin/env", [
          "node",
          CLI,
          "claim",
          "--registry",
          registryPath,
          "--worktree",
          wt,
          "--pid",
          String(ALIVE_PID),
          "--json",
        ]).then(({ stdout }) => JSON.parse(stdout)),
      ),
    );
    const bases = results.map((entry) => entry.base);
    assert.equal(new Set(bases).size, 6, `round ${round}: distinct bases, got ${bases.join(",")}`);
    const saved = JSON.parse(await readFile(registryPath, "utf8"));
    assert.equal(saved.claims.length, 6, `round ${round}: every claim is recorded`);
  }
});

test("the CLI prints ORVLET_PORT_BASE and list shows the claim", async (t) => {
  const { registryPath, worktreeA } = await fixture(t);
  const env = ["node", CLI, "claim", "--registry", registryPath, "--worktree", worktreeA, "--pid", String(ALIVE_PID)];
  const { stdout } = await exec("/usr/bin/env", env);
  assert.match(stdout, /^ORVLET_PORT_BASE=41000$/m);
  const { stdout: list } = await exec("/usr/bin/env", ["node", CLI, "list", "--registry", registryPath]);
  assert.match(list, /41000\+16/);
  assert.match(list, /wt-a/);
});
