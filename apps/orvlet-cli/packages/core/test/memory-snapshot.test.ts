// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/memory-snapshot.test.ts
// Memory snapshots (specs/memory-snapshots.md): deterministic sealing, tamper detection, provenance
// downgrade on import, conflicts, secret and exclusion refusal, dry run and undo.
import assert from "node:assert/strict";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { parseMemoryFile, isUserApprovedPin } from "../src/memory/record.ts";
import {
  exportMemorySnapshot,
  importMemorySnapshot,
  sealMemorySnapshot,
  serializeMemorySnapshot,
  verifyMemorySnapshot,
} from "../src/memory/snapshot.ts";
import { addMemoryExclusion } from "../src/memory/store-revisions.ts";
import { reviewFixture } from "./memory-review-harness.ts";

const USER_PIN = `---
name: tabs-not-spaces
description: The user wants tabs in this project
metadata:
  type: feedback
  layer: pinned
  pinnedBy: user
  editedBy: user
  editedAt: 2026-10-01
  customKey: kept
---

Use tabs for indentation. Why: the user said so.
`;

async function seeded() {
  const fx = await reviewFixture();
  const store = fx.store();
  await writeFile(join(fx.memoryRoot, "tabs-not-spaces.md"), USER_PIN);
  await store.retain({ name: "build-command", description: "How to build", content: "Run pnpm build.", modelWrite: { sessionId: "task-1" } });
  await store.retain({ name: "old-fact", description: "An old fact", content: "Old text." });
  await store.archive("old-fact");
  return fx;
}

test("export seals active and archived memories deterministically", async (t) => {
  const fx = await seeded();
  t.after(() => fx.cleanup());
  const first = await exportMemorySnapshot(fx.store(), "2026-10-20T00:00:00.000Z");
  const second = await exportMemorySnapshot(fx.store(), "2026-10-21T09:00:00.000Z");
  assert.deepEqual(first.entries.map((e) => `${e.state}/${e.name}`), ["active/build-command", "active/tabs-not-spaces", "archived/old-fact"]);
  assert.equal(first.digest, second.digest, "createdAt is outside the digest");
  assert.match(first.digest, /^[a-f0-9]{64}$/u);
  const verified = verifyMemorySnapshot(serializeMemorySnapshot(first));
  assert.equal(verified.verification.valid, true);
  assert.deepEqual([verified.verification.active, verified.verification.archived], [2, 1]);
  // Input order does not matter.
  const reversed = sealMemorySnapshot([...first.entries].reverse(), first.createdAt);
  assert.equal(reversed.digest, first.digest);
});

test("verification detects every kind of tampering", async (t) => {
  const fx = await seeded();
  t.after(() => fx.cleanup());
  const text = serializeMemorySnapshot(await exportMemorySnapshot(fx.store(), "2026-10-20T00:00:00.000Z"));
  const mutate = (change: (value: any) => void) => {
    const value = JSON.parse(text);
    change(value);
    return verifyMemorySnapshot(JSON.stringify(value)).verification;
  };
  const cases: [string, (value: any) => void, RegExp][] = [
    ["content", (v) => { v.entries[0].content += "x"; }, /does not match its SHA-256/u],
    ["content and hash", (v) => { v.entries[0].content = "---\nname: x\ndescription: y\n---\n\nz\n"; v.entries[0].sha256 = "0".repeat(64); }, /SHA-256/u],
    ["digest", (v) => { v.digest = "f".repeat(64); }, /digest does not match/u],
    ["order", (v) => { v.entries.reverse(); }, /canonical order/u],
    ["duplicate", (v) => { v.entries.push(v.entries[0]); }, /appears twice|canonical order/u],
    ["name", (v) => { v.entries[0].name = "../escape"; }, /invalid memory name/u],
    ["version", (v) => { v.version = 2; }, /Unsupported memory snapshot version/u],
    ["format", (v) => { v.format = "other"; }, /not an Orvlet memory snapshot/u],
    ["state", (v) => { v.entries[0].state = "pinned"; }, /invalid state/u],
  ];
  for (const [label, change, pattern] of cases) {
    const result = mutate(change);
    assert.equal(result.valid, false, label);
    assert.ok(result.problems.some((problem) => pattern.test(problem)), `${label}: ${result.problems.join(" | ")}`);
  }
  assert.equal(verifyMemorySnapshot("not json").verification.valid, false);
});

test("import downgrades provenance, keeps unknown keys and never overwrites", async (t) => {
  const fx = await seeded();
  t.after(() => fx.cleanup());
  const snapshot = (await exportMemorySnapshot(fx.store(), "2026-10-20T00:00:00.000Z"));
  const target = fx.store(fx.otherMemoryRoot);
  await target.retain({ name: "build-command", description: "Local build note", content: "Run make." });
  const result = await importMemorySnapshot({ store: target, snapshot, changeId: "import-test-0001", importedAt: "2026-10-20T01:00:00.000Z" });
  assert.deepEqual(result.items.map((i) => `${i.name}:${i.outcome}`), ["build-command:exists", "tabs-not-spaces:imported", "old-fact:imported"]);
  assert.equal(result.imported, 2);
  assert.equal(result.changeId, "import-test-0001");
  // The existing memory is untouched.
  assert.equal((await target.get("build-command"))?.body, "Run make.");
  const raw = await readFile(join(fx.otherMemoryRoot, "tabs-not-spaces.md"), "utf8");
  const record = parseMemoryFile("tabs-not-spaces", raw, 0);
  assert.equal(record.author, "model");
  assert.equal(record.pinApprovedByUser, false);
  assert.equal(record.editedByUser, false);
  assert.equal(record.layer, "pinned");
  assert.equal(isUserApprovedPin(record), false, "an imported pin is never loaded into every request");
  assert.match(raw, /customKey: kept/u);
  assert.match(raw, new RegExp(`snapshot: ${snapshot.digest}`, "u"));
  assert.match(raw, /claimedAuthor: user/u);
  assert.ok((await target.get("old-fact", { archived: true })) !== undefined, "archived entries land in the archive");
  const index = await readFile(join(fx.otherMemoryRoot, "MEMORY.md"), "utf8");
  assert.match(index, /tabs-not-spaces\.md/u);
  assert.doesNotMatch(index, /old-fact/u);
  const state = await target.readState();
  assert.ok(state.revision >= 1);
  // Importing again leaves everything alone.
  const again = await importMemorySnapshot({ store: target, snapshot, changeId: "import-test-0002", importedAt: "2026-10-20T02:00:00.000Z" });
  assert.equal(again.imported, 0);
  assert.ok(again.items.every((item) => item.outcome === "exists"));
  assert.equal(again.changeId, undefined);
});

test("model-written memories lose their foreign origin task on import", async (t) => {
  const fx = await seeded();
  t.after(() => fx.cleanup());
  const snapshot = await exportMemorySnapshot(fx.store(), "2026-10-20T00:00:00.000Z");
  const target = fx.store(fx.otherMemoryRoot);
  await importMemorySnapshot({ store: target, snapshot, changeId: "import-test-0003", importedAt: "2026-10-20T01:00:00.000Z" });
  const record = await target.get("build-command");
  assert.equal(record?.author, "model");
  assert.equal(record?.originSessionId, undefined);
  assert.match(await readFile(join(fx.otherMemoryRoot, "build-command.md"), "utf8"), /claimedAuthor: model/u);
});

test("secrets, exclusions and malformed entries are refused; dry run writes nothing", async (t) => {
  const fx = await reviewFixture();
  t.after(() => fx.cleanup());
  const entry = (name: string, body: string, description = "A note") => ({
    name,
    state: "active" as const,
    content: `---\nname: ${name}\ndescription: ${description}\n---\n\n${body}\n`,
  });
  const snapshot = sealMemorySnapshot(
    [
      entry("api-key", "token: ghp_abcdefghijklmnopqrstuvwxyz0123456789"),
      entry("about-payroll", "The payroll system is in Rust."),
      { name: "no-frontmatter", state: "active", content: "Just text.\n" },
      { name: "aliases", state: "active", content: "---\nname: &a aliases\ndescription: *a\n---\n\nBody.\n" },
      entry("fine-note", "A plain fact."),
    ],
    "2026-10-20T00:00:00.000Z",
  );
  const store = fx.store(fx.otherMemoryRoot);
  await addMemoryExclusion(store, { kind: "phrase", phrase: "payroll" });
  const dry = await importMemorySnapshot({ store, snapshot, changeId: "import-test-0004", importedAt: "2026-10-20T01:00:00.000Z", dryRun: true });
  const outcomes = Object.fromEntries(dry.items.map((i) => [i.name, i.outcome]));
  assert.deepEqual(outcomes, { "about-payroll": "refused", aliases: "refused", "api-key": "refused", "fine-note": "imported", "no-frontmatter": "refused" });
  const reasons = Object.fromEntries(dry.items.map((i) => [i.name, i.reason ?? ""]));
  assert.match(reasons["api-key"]!, /looks like a secret/u);
  assert.match(reasons["about-payroll"]!, /payroll|exclu|not remember/iu);
  assert.match(reasons["no-frontmatter"]!, /no frontmatter/u);
  assert.match(reasons.aliases!, /plain YAML mapping/u);
  assert.equal(dry.dryRun, true);
  assert.equal((await readdir(fx.otherMemoryRoot)).filter((name) => name.endsWith(".md") && name !== "MEMORY.md").length, 0);
  const real = await importMemorySnapshot({ store, snapshot, changeId: "import-test-0005", importedAt: "2026-10-20T01:00:00.000Z" });
  assert.equal(real.imported, 1);
  assert.equal((await store.get("fine-note"))?.author, "model");
});

test("an import is one undoable change", async (t) => {
  const fx = await seeded();
  t.after(() => fx.cleanup());
  const snapshot = await exportMemorySnapshot(fx.store(), "2026-10-20T00:00:00.000Z");
  const target = fx.store(fx.otherMemoryRoot);
  const result = await importMemorySnapshot({ store: target, snapshot, changeId: "import-test-0006", importedAt: "2026-10-20T01:00:00.000Z" });
  assert.equal(result.imported, 3);
  await target.undoChange("import-test-0006");
  assert.deepEqual((await target.list()).map((r) => r.name), []);
  const archived = (await target.list({ archived: true })).map((r) => r.name).sort();
  assert.ok(archived.includes("build-command") && archived.includes("tabs-not-spaces"), archived.join(","));
  const index = await readFile(join(fx.otherMemoryRoot, "MEMORY.md"), "utf8").catch(() => "");
  assert.doesNotMatch(index, /tabs-not-spaces|build-command/u);
});
