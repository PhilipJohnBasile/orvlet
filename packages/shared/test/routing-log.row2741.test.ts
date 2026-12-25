// Run with: pnpm exec tsx --test packages/shared/test/routing-log.row2741.test.ts
// Row 2741: one rotating line per turn naming the answering path, truncated query, never breaks a reply, viewable.
import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { createRoutingLog } from "../src/node/routing-log.js";

const dirs: string[] = [];
after(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});
const tmp = async () => {
  const dir = await mkdtemp(join(tmpdir(), "routing-log-"));
  dirs.push(dir);
  return dir;
};

test("each turn appends one line with the path, latency and a truncated query", async () => {
  const file = join(await tmp(), "logs", "routing.jsonl");
  const log = createRoutingLog({ file, now: () => 1_700_000_000_000 });
  assert.equal(await log.logTurn("deterministic", 3.456, "cost this out", { turn: 1 }), true);
  assert.equal(await log.logTurn("model-timeout", 20_001.2, "x".repeat(500)), true);
  const lines = (await readFile(file, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(lines.length, 2);
  assert.deepEqual(lines[0], { turn: 1, ts: 1_700_000_000_000, path: "deterministic", latencyMs: 3.5, query: "cost this out" });
  assert.equal(lines[1].path, "model-timeout");
  assert.equal(lines[1].query.length, 200, "the query is cut at 200 characters");
});

test("the file rotates at the size limit and keeps a bounded number of backups", async () => {
  const dir = await tmp();
  const file = join(dir, "routing.jsonl");
  const log = createRoutingLog({ file, maxBytes: 300, backups: 2 });
  for (let index = 0; index < 20; index += 1) await log.logTurn("model", 1, `query number ${index}`, { index });
  const names = (await readdir(dir)).sort();
  assert.deepEqual(names, ["routing.jsonl", "routing.jsonl.1", "routing.jsonl.2"], "current file plus two backups, no more");
  const recent = await log.readRecent(100);
  assert.equal(recent.at(-1)?.index, 19, "newest last");
  assert.ok(recent.length < 20, "the oldest lines rotated out");
  assert.deepEqual(recent.map((entry) => entry.index), [...recent.map((entry) => entry.index)].sort((a, b) => Number(a) - Number(b)), "in order across files");
});

test("logging never breaks a reply: an unwritable location returns false, never throws", async () => {
  const dir = await tmp();
  await writeFile(join(dir, "blocker"), "a file where a folder is needed");
  const log = createRoutingLog({ file: join(dir, "blocker", "routing.jsonl") });
  assert.equal(await log.logTurn("error", 1, "q"), false);
  assert.deepEqual(await log.readRecent(), [], "and reading a missing log is empty, not an error");
});

test("a damaged line is skipped when the log is read", async () => {
  const file = join(await tmp(), "routing.jsonl");
  await writeFile(file, `${JSON.stringify({ ts: 1, path: "model", latencyMs: 1, query: "a" })}\nnot json\n${JSON.stringify({ ts: 2, path: "error", latencyMs: 2, query: "b" })}\n`);
  const entries = await createRoutingLog({ file }).readRecent();
  assert.deepEqual(entries.map((entry) => entry.path), ["model", "error"]);
});
