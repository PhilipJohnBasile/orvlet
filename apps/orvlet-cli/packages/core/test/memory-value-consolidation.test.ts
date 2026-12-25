// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/memory-value-consolidation.test.ts
// Idle-time consolidation by measured value (specs/agent-memory.md, "Idle-time consolidation by
// measured value"): expiry, protected notes, summarising merges, restore and the idle trigger.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, rm, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { NodeFileSystemAdapter } from "../../adapters/src/fs/index.ts";
import { consolidateMemoryStore } from "../src/memory/consolidation-apply.ts";
import { createIdleConsolidationScheduler, runIdleMemoryConsolidation } from "../src/memory/idle-consolidation.ts";
import { newExclusionId } from "../src/memory/exclusions.ts";
import { FileMemoryStore } from "../src/memory/store.ts";
import { memoryValue, summariseMergedBody } from "../src/memory/value.ts";

const DAY = 86_400_000;

async function withStore(run: (store: FileMemoryStore, root: string, clock: { now: number }) => Promise<void>) {
  const base = await mkdtemp(join(tmpdir(), "orvlet-memory-value-"));
  const root = join(base, "memory");
  await mkdir(root, { recursive: true });
  const clock = { now: Date.now() };
  try {
    await run(new FileMemoryStore({ fileSystem: new NodeFileSystemAdapter(), rootDir: root, now: () => clock.now }), root, clock);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}

/** Memory age comes from the file's modified time, so a test ages a note by moving that time back. */
async function age(root: string, name: string, days: number, clock: { now: number }): Promise<void> {
  const when = new Date(clock.now - days * DAY);
  await utimes(join(root, `${name}.md`), when, when);
}

const modelNote = (name: string, content: string) => ({ name, description: `About ${name}`, content, modelWrite: { sessionId: "s1" } });

test("a never-recalled, year-idle model note expires into the archive and can be restored", async () => {
  await withStore(async (store, root, clock) => {
    await store.retain(modelNote("stale-fact", "Quarterly widgets are blue."));
    await age(root, "stale-fact", 400, clock);
    const { plan } = await store.plan();
    assert.deepEqual(plan.expired, ["stale-fact"]);
    const result = await consolidateMemoryStore(store);
    assert.deepEqual(result.archivedExpired.length, 1);
    assert.ok(!(await readdir(root)).includes("stale-fact.md"));
    assert.equal((await readdir(join(root, "archive"))).length, 1, "archived, never deleted");
    assert.ok((await store.readState()).consolidationLog.some((entry) => entry.action === "expire"));
    await store.restore(result.archivedExpired[0]!.replace(/\.md$/u, ""));
    assert.ok((await readdir(root)).includes("stale-fact.md"));
  });
});

test("recalled, recent, pinned, identity, user-written and excluded notes never expire", async () => {
  await withStore(async (store, root, clock) => {
    await store.retain(modelNote("recalled", "Used now and then."));
    await store.retain(modelNote("pinned-note", "Pinned fact."));
    await store.edit("pinned-note", { layer: "pinned" });
    await store.retain(modelNote("identity-note", "Who I am."));
    await store.edit("identity-note", { layer: "identity" });
    await store.retain({ name: "by-user", description: "User note", content: "User wrote this." });
    await store.retain(modelNote("hidden-note", "Mentions the zebra topic."));
    await store.recordRecall(["recalled"]);
    await store.updateState((state) => {
      state.exclusions.push({ id: newExclusionId(), kind: "phrase", phrase: "zebra", createdAt: clock.now });
    });
    for (const name of ["recalled", "pinned-note", "identity-note", "by-user", "hidden-note"]) await age(root, name, 400, clock);
    await store.retain(modelNote("recent", "Written just now."));
    const { plan } = await store.plan();
    assert.deepEqual(plan.expired, []);
    await age(root, "recent", 400, clock);
    assert.deepEqual((await store.plan()).plan.expired, ["recent"], "the same note does expire once it is old, so the rest were protected");
  });
});

test("value grows with recalls and salience and halves every 180 idle days", () => {
  const base = { layer: "semantic", salience: 0.5, updatedAtMs: 0 } as never;
  const now = 180 * DAY;
  const idle = memoryValue(base, undefined, now);
  assert.ok(Math.abs(idle - 0.25) < 1e-9);
  assert.ok(memoryValue(base, { recallCount: 3, lastRecalledAt: 0 }, now) > idle);
  assert.ok(memoryValue({ ...(base as object), salience: 0.9 } as never, undefined, now) > idle);
});

test("a long merged body shrinks each merged section to a digest; short bodies are untouched", () => {
  const long = `Kept line.\n\nMerged from other (2025-01-01):\n${"first line ".repeat(30)}\nsecond line that is dropped\n\n${"padding ".repeat(200)}`;
  const shrunk = summariseMergedBody(long);
  assert.ok(shrunk.length < long.length);
  assert.doesNotMatch(shrunk, /second line that is dropped/u);
  assert.match(shrunk, /Merged from other \(2025-01-01\):/u);
  assert.equal(summariseMergedBody("short"), "short");
});

test("the idle pass runs once per interval and records the pass even when nothing changed", async () => {
  await withStore(async (store, root, clock) => {
    await store.retain(modelNote("stale-fact", "Quarterly widgets are blue."));
    await age(root, "stale-fact", 400, clock);
    const first = await runIdleMemoryConsolidation(store);
    assert.equal(first?.archivedExpired.length, 1);
    assert.equal(await runIdleMemoryConsolidation(store), undefined, "within the interval");
    clock.now += 7 * 3_600_000;
    assert.equal(await runIdleMemoryConsolidation(store), undefined, "nothing left to do");
    assert.equal((await store.readState()).lastConsolidatedAt, clock.now);
  });
});

test("the idle scheduler fires only after a quiet period and every touch restarts it", () => {
  const timers = new Map<number, { cb: () => void; ms: number }>();
  let next = 0;
  let runs = 0;
  const scheduler = createIdleConsolidationScheduler({
    quietMs: 1000,
    run: async () => {
      runs += 1;
    },
    timers: {
      set: (cb, ms) => {
        const id = ++next;
        timers.set(id, { cb: () => { timers.delete(id); cb(); }, ms });
        return next;
      },
      clear: (handle) => void timers.delete(handle as number),
    },
  });
  scheduler.touch();
  scheduler.touch();
  assert.equal(timers.size, 1, "a touch replaces the pending timer");
  [...timers.values()][0]!.cb();
  assert.equal(runs, 1);
  scheduler.touch();
  scheduler.cancel();
  assert.equal(timers.size, 0);
  scheduler.touch();
  assert.equal(timers.size, 0, "cancelled for good");
});
