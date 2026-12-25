// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/renderProfileHarness.row2254.test.ts
// specs/render-profiling-harness.md
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import test from "node:test";
import { promisify } from "node:util";
import { ProfileCollector } from "../perf/collector.js";
import { FINAL_SENTENCE, buildMarkdown, chunkPrefixes, mulberry32 } from "../perf/fixtures.js";
import { renderReport } from "../perf/report.js";
import { median, percentile, summarize } from "../perf/stats.js";

const run = promisify(execFile);
const exec = (args: string[]) =>
  run("pnpm", ["perf:render", "--", ...args], { cwd: new URL("..", import.meta.url).pathname, timeout: 240000 }).then(
    (r) => ({ code: 0, ...r }),
    (e: { code: number; stdout: string; stderr: string }) => ({ code: e.code, stdout: e.stdout, stderr: e.stderr }),
  );

test("fixtures are deterministic and end with the completion sentence", () => {
  assert.equal(buildMarkdown(3), buildMarkdown(3));
  assert.notEqual(buildMarkdown(3), buildMarkdown(3, 7));
  assert.ok(buildMarkdown(2).endsWith(FINAL_SENTENCE));
  const a = mulberry32(1);
  const b = mulberry32(1);
  assert.deepEqual([a(), a(), a()], [b(), b(), b()]);
  const prefixes = chunkPrefixes("abcdefghij", 4);
  assert.deepEqual(prefixes, ["abcd", "abcdefgh", "abcdefghij"]);
});

test("statistics: median, percentile and spread", () => {
  assert.equal(median([9, 1, 5]), 5);
  assert.equal(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 95), 10);
  assert.deepEqual(summarize([4, 5, 6]), { median: 5, min: 4, max: 6, spread: 0.4 });
});

test("self time subtracts the directly nested profiled regions", () => {
  const collector = new ProfileCollector();
  collector.onRender("ConversationTimeline", "mount", 10, 0, 0, 0);
  collector.onRender("TurnRow", "mount", 6, 0, 0, 0);
  collector.onRender("MessageResponse", "mount", 5, 0, 0, 0);
  collector.onRender("MessageResponse", "update", 1, 0, 0, 0);
  const result = collector.result();
  assert.deepEqual(result.MessageResponse, { renders: 2, actualMs: 6, selfMs: 6 });
  assert.equal(result.TurnRow!.selfMs, 0);
  assert.equal(result.ConversationTimeline!.selfMs, 4);
});

test("report lists regions with median, range and spread", () => {
  const result = (ms: number) => ({
    regions: Object.fromEntries(["ConversationTimeline", "TurnRow", "MessageResponse"].map((id) => [id, { renders: 3, actualMs: ms, selfMs: ms / 2 }])),
    longTaskCount: 0, longTaskMs: 0, frameGapMax: 1, frameGapP95: 0, commits: 3, oldTurnRendersPerCommit: [1, 1, 1], completed: true,
  });
  const text = renderReport({ target: "jsdom", throttle: 4, runs: 3, node: "v", react: "19", cpu: "cpu", seed: 1 }, { "streamed-chat": [result(10), result(12), result(14)] });
  assert.match(text, /CDP CPU throttling x4/u);
  assert.match(text, /\| MessageResponse \| 3 \(3\.\.3, 0%\) \| 12\.0 \(10\.0\.\.14\.0, 33%\) \| 6\.0 \(5\.0\.\.7\.0, 33%\) \|/u);
});

test("jsdom refuses CPU throttling and a missing Chromium is reported, not faked", async () => {
  const refused = await exec(["--throttle", "4"]);
  assert.equal(refused.code, 2);
  assert.match(refused.stderr, /needs --target chromium/u);
  const missing = await exec(["--target", "chromium", "--chromium-path", "/nonexistent/chrome", "--runs", "1"]);
  assert.equal(missing.code, 2);
  assert.match(missing.stderr, /No local Chromium/u);
});

test("a jsdom replay of the streamed chat is complete and repeats the same render counts", async () => {
  const counts: string[] = [];
  for (let i = 0; i < 2; i += 1) {
    const out = await exec(["--runs", "1", "--scenario", "streamed-chat"]);
    assert.equal(out.code, 0, out.stderr);
    assert.match(out.stdout, /## streamed-chat/u);
    counts.push(/\| Commits \| (\d+)/u.exec(out.stdout)?.[1] ?? "");
  }
  assert.equal(counts[0], counts[1]);
  assert.equal(counts[0], "22");
});
