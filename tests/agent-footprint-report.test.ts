// Run with: pnpm exec tsx --test tests/agent-footprint-report.test.ts (specs/agent-footprint-bench.md)
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
// @ts-expect-error plain .mjs helper
import { compareTable, compareWarnings, median, parseTimeOutput, repeatMetrics, summarize } from "../scripts/lib/footprint-report.mjs";
// @ts-expect-error plain .mjs helper
import { blockStorageDelta, blockStorageRate, parseBlockStorageBytes } from "../scripts/lib/disk-io.mjs";

const MAC = `        1.52 real         1.10 user         0.30 sys
         90112000  maximum resident set size
                 3  block input operations
                41  block output operations
`;
const LINUX = `\tUser time (seconds): 1.10\n\tSystem time (seconds): 0.30\n\tElapsed (wall clock) time (h:mm:ss or m:ss): 0:01.52\n\tMaximum resident set size (kbytes): 88000\n\tFile system inputs: 3\n\tFile system outputs: 41\n`;

test("parses macOS and Linux time output", () => {
  assert.deepEqual(parseTimeOutput(MAC), { wallSeconds: 1.52, cpuSeconds: 1.4, maxRssBytes: 90112000, blockIn: 3, blockOut: 41 });
  const linux = parseTimeOutput(LINUX);
  assert.equal(linux?.maxRssBytes, 88000 * 1024);
  assert.equal(linux?.blockOut, 41);
  assert.equal(parseTimeOutput("nothing"), undefined);
});

test("median and spread", () => {
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([4, 1, 2, 3]), 2.5);
  assert.deepEqual(summarize([5, 1, 3]), { median: 3, min: 1, max: 5, n: 3 });
});

function fake(label: string, rss: number, sha: string) {
  const repeats = [1, 2, 3].map((i) => repeatMetrics({ tasks: [{ cpuSeconds: i, maxRssBytes: rss * 1048576, blockIn: 1, blockOut: 2 }], peakSumRssBytes: rss * 1048576 * 2, wallSeconds: 2, diskBytes: 2048 }));
  const summary = Object.fromEntries(Object.keys(repeats[0]).map((k) => [k, summarize(repeats.map((r: Record<string, number>) => r[k]))]));
  const environment = { platform: "darwin", arch: "arm64", node: "v1", cpuModel: "X", totalMemMb: 1, bundleSha256: sha };
  return { label, config: { tasks: 1, repeats: 3, steps: 1, payloadKb: 1 }, repeats, summary, environment };
}

test("rusage counters become energy, disk and footprint metrics", () => {  const metrics = repeatMetrics({
    tasks: [{ cpuSeconds: 1 }], peakSumRssBytes: 0, wallSeconds: 1, diskBytes: 0,
    rusage: { energyNj: 2_500_000_000, diskReadBytes: 3 * 1048576, diskWriteBytes: 5 * 1048576, peakFootprintBytes: 7 * 1048576, instructions: 4e9, processes: 3 },
  });
  assert.equal(metrics.energyJoules, 2.5);
  assert.equal(metrics.diskReadMb, 3);
  assert.equal(metrics.diskWriteMb, 5);
  assert.equal(metrics.peakFootprintMb, 7);
  assert.equal(metrics.instructionsBillions, 4);
  assert.equal(repeatMetrics({ tasks: [{}], peakSumRssBytes: 0, wallSeconds: 1, diskBytes: 0 }).energyJoules, 0);
});

test("IOKit block-storage counters give physical disk bytes for a run", () => {
  const text = `
      "Statistics" = {"Operations (Write)"=0,"Bytes (Read)"=0,"Errors (Write)"=0,"Bytes (Write)"=0}
      "Statistics" = {"Operations (Write)"=6107639,"Bytes (Read)"=35140863629312,"Errors (Write)"=0,"Bytes (Write)"=2746618691584}
      "Statistics" = {"Bytes (Write)"=1048576,"Bytes (Read)"=2048}
  `;
  const before = parseBlockStorageBytes(text);
  assert.equal(before.devices, 3);
  assert.equal(before.readBytes, 35140863629312 + 2048);
  assert.equal(before.writeBytes, 2746618691584 + 1048576);
  const after = parseBlockStorageBytes(text.replace("2746618691584", "2746618691584"));
  assert.deepEqual(blockStorageDelta(before, after), { readBytes: 0, writeBytes: 0, devices: 3 });
  const grown = parseBlockStorageBytes(text.replace('"Bytes (Write)"=1048576', '"Bytes (Write)"=5242880'));
  assert.deepEqual(blockStorageDelta(before, grown), { readBytes: 0, writeBytes: 4 * 1048576, devices: 3 });
  assert.deepEqual(blockStorageRate({ readBytes: 2_000_000, writeBytes: 4_000_000, devices: 1 }, 2), { readBytesPerSecond: 1_000_000, writeBytesPerSecond: 2_000_000 });
  assert.deepEqual(blockStorageRate({ readBytes: 1, writeBytes: 1, devices: 1 }, 0), { readBytesPerSecond: 0, writeBytesPerSecond: 0 });
  assert.deepEqual(parseBlockStorageBytes("no statistics here"), { readBytes: 0, writeBytes: 0, devices: 0 });
});

test("system disk metrics report physical bytes and the idle baseline", () => {
  const metrics = repeatMetrics({
    tasks: [{}], peakSumRssBytes: 0, wallSeconds: 2, diskBytes: 0,
    systemDisk: { readBytes: 3 * 1048576, writeBytes: 9 * 1048576, devices: 2, idleWriteBytesPerSecond: 1024 },
  });
  assert.equal(metrics.systemDiskReadMb, 3);
  assert.equal(metrics.systemDiskWriteMb, 9);
  assert.equal(metrics.idleDiskWriteMbPerSecond, 1024 / 1048576);
  assert.equal(repeatMetrics({ tasks: [{}], peakSumRssBytes: 0, wallSeconds: 1, diskBytes: 0 }).systemDiskWriteMb, 0);
});

test("compare table shows medians, relative change and warnings", () => {  const before = fake("before", 100, "a".repeat(64));
  const after = fake("after", 50, "b".repeat(64));
  const table = compareTable(before, after);
  assert.match(table, /Peak RSS, largest process \(MB\) \| 100\.0 \(100\.0\.\.100\.0\) \| 50\.0 \(50\.0\.\.50\.0\) \| -50\.0%/u);
  assert.match(table, /CPU time[^|]*\| 2\.00 \(1\.00\.\.3\.00\) \| 2\.00/u);
  assert.deepEqual(compareWarnings(before, after), []);
  assert.equal(compareWarnings(before, fake("same", 100, "a".repeat(64))).length, 1);
});

const run = promisify(execFile);
const root = new URL("..", import.meta.url).pathname;
const bundle = join(root, "apps/orvlet-cli/packages/cli/dist/orvlet.cjs");
test("a real 2-task run through the built CLI writes a JSON and Markdown report", { skip: !existsSync(bundle) }, async () => {
  const out = await mkdtemp(join(tmpdir(), "footprint-test-"));
  const { stdout } = await run("pnpm", ["exec", "tsx", "scripts/bench-agent-footprint.mts", "run", "--cli", bundle, "--label", "t", "--out", out, "--tasks", "2", "--repeats", "1", "--steps", "2", "--payload-kb", "4"], { cwd: root, timeout: 240000 });
  assert.match(stdout, /Peak RSS, all tasks summed/u);
  const report = JSON.parse(await readFile(join(out, "t.json"), "utf8"));
  assert.ok(report.summary.peakSumRssMb.median > 20);
  assert.ok(report.summary.cpuSeconds.median > 0);
  assert.ok(report.summary.diskBytesKb.median >= 16);
});
