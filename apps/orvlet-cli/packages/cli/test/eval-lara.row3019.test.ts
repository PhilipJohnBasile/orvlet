// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/eval-lara.row3019.test.ts
// Row 3019: the `orvlet eval --lara` command reads a committed fixture, writes a receipt and
// reports the gate without a model, network or Git repository.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { RunContext } from "@orvlet/shared-types";
import { runLaraCommand } from "../src/eval-lara.js";

function fakeContext(): { ctx: RunContext; stdout: string[]; stderr: string[] } {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const stream = (lines: string[]) => ({ write: (chunk: string) => (lines.push(chunk), true) });
  return {
    ctx: { stdout: stream(stdout), stderr: stream(stderr) } as unknown as RunContext,
    stdout,
    stderr,
  };
}

test("the LARA command writes a receipt with the gate and the LARA detail", async () => {
  const folder = await mkdtemp(join(tmpdir(), "orvlet-lara-"));
  try {
    const fixture = {
      format: "orvlet.lara-fixture",
      version: 1,
      name: "mini",
      items: [
        { id: "s0t0", group: "s0", judgeProbabilities: [0.6, 0.3, 0.1], gold: 0 },
        { id: "s0t1", group: "s0", judgeProbabilities: [0.2, 0.6, 0.2], gold: 1 },
        { id: "s1t0", group: "s1", judgeProbabilities: [0.1, 0.3, 0.6], gold: 2 },
        { id: "s1t1", group: "s1", judgeProbabilities: [0.7, 0.2, 0.1], gold: 0 },
      ],
    };
    const fixturePath = join(folder, "fixture.json");
    await writeFile(fixturePath, JSON.stringify(fixture));
    const out = join(folder, "report.json");
    const { ctx, stdout } = fakeContext();
    const code = await runLaraCommand({ ctx, cwd: folder, lara: fixturePath, seeds: "2", out, json: false });
    assert.equal(code, 0);
    const report = JSON.parse(await readFile(out, "utf8")) as {
      format: string;
      fixture: { sha256: string; items: number };
      budgets: { labels: number; laraDetail: { parameters: { bias: number[] } } }[];
      gate: Record<string, boolean>;
      reportSha256: string;
    };
    assert.equal(report.format, "orvlet.lara-budget");
    assert.equal(report.fixture.items, 4);
    assert.equal(report.fixture.sha256.length, 64);
    assert.equal(report.budgets.length, 2);
    assert.equal(report.budgets[0]!.labels, 1);
    assert.equal(report.budgets[1]!.labels, 1);
    assert.equal(report.budgets[0]!.laraDetail.parameters.bias.length, 3);
    assert.equal(Object.keys(report.gate).length, 4);
    assert.equal(report.reportSha256.length, 64);
    assert.match(stdout.join(""), /LARA mini/);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

test("the LARA command refuses a fixture with the wrong format and an invalid budget", async () => {
  const folder = await mkdtemp(join(tmpdir(), "orvlet-lara-"));
  try {
    const fixturePath = join(folder, "fixture.json");
    await writeFile(fixturePath, JSON.stringify({ format: "other", version: 1, items: [] }));
    const first = fakeContext();
    assert.equal(await runLaraCommand({ ctx: first.ctx, cwd: folder, lara: fixturePath, json: false }), 2);
    assert.match(first.stderr.join(""), /orvlet\.lara-fixture/);
    await writeFile(
      fixturePath,
      JSON.stringify({
        format: "orvlet.lara-fixture",
        version: 1,
        name: "mini",
        items: [
          { id: "a", judgeProbabilities: [0.6, 0.4], gold: 1 },
          { id: "b", judgeProbabilities: [0.4, 0.6], gold: 1 },
        ],
      }),
    );
    const second = fakeContext();
    assert.equal(await runLaraCommand({ ctx: second.ctx, cwd: folder, lara: fixturePath, budgets: ["1.5"], json: false }), 2);
    assert.match(second.stderr.join(""), /between 0 and 1/);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});
