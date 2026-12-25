import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createLocalUsageReader, summarizeNativeUsage } from "../src/main/peerEnvironments/localUsageReader.js";

const result = (usage: object[], found = true) => ({ scannedAt: 1, sinceMs: null, sources: [{ agent: "claude-code", location: "x", found, filesRead: 1 }], usage }) as never;

test("row 3068: native tokens are summed, recorded cost only, nothing estimated", () => {
  const answer = summarizeNativeUsage(result([{ inputTokens: 100, outputTokens: 20, reportedCostUsd: 0.5 }, { inputTokens: 10, outputTokens: 5 }]));
  assert.deepEqual({ status: answer.status, tokens: answer.tokens, costUsd: answer.costUsd }, { status: "ready", tokens: 135, costUsd: 0.5 });
  assert.equal(summarizeNativeUsage(result([], false)).status, "unavailable");
});

test("row 3068: the first call answers scanning, then ready; a stale result rescans and stays visible while scanning", async () => {
  let clock = 0;
  let release: () => void = () => {};
  let scans = 0;
  const read = createLocalUsageReader({
    now: () => clock,
    scan: () => new Promise((resolve) => { scans += 1; release = () => resolve(result([{ inputTokens: 7, outputTokens: 1 }])); }),
  });
  assert.equal((await read()).status, "scanning");
  release();
  await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(await read(), { status: "ready", tokens: 8, costUsd: 0, historyKey: undefined });
  assert.equal(scans, 1);
  clock = 6 * 60_000;
  const stale = await read();
  assert.equal(stale.status, "scanning");
  assert.equal(stale.tokens, 8);
  assert.equal(scans, 2);
});

test("row 3068: a second instance's reader reports its own home's history, scanning first", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "orvlet-usage-home-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  await mkdir(join(home, ".claude", "projects", "p"), { recursive: true });
  await writeFile(
    join(home, ".claude", "projects", "p", "a.jsonl"),
    JSON.stringify({ type: "assistant", timestamp: new Date().toISOString(), requestId: "r9", message: { id: "m9", model: "claude-fixture", usage: { input_tokens: 1500, output_tokens: 500 } } }) + "\n",
  );
  const read = createLocalUsageReader({ home });
  assert.equal((await read()).status, "scanning", "the first answer is scanning while its files are read");
  let answer = await read();
  for (let i = 0; i < 50 && answer.status === "scanning"; i += 1) {
    await new Promise((r) => setTimeout(r, 20));
    answer = await read();
  }
  assert.equal(answer.status, "ready");
  assert.equal(answer.tokens, 2000, "only this home's recorded tokens, nothing estimated");
  const empty = await mkdtemp(join(tmpdir(), "orvlet-usage-empty-"));
  t.after(() => rm(empty, { recursive: true, force: true }));
  const readEmpty = createLocalUsageReader({ home: empty });
  await readEmpty();
  let emptyAnswer = await readEmpty();
  for (let i = 0; i < 50 && emptyAnswer.status === "scanning"; i += 1) {
    await new Promise((r) => setTimeout(r, 20));
    emptyAnswer = await readEmpty();
  }
  assert.equal(emptyAnswer.status, "unavailable", "a home with no agent history reports unavailable, not the other instance's figures");
});
