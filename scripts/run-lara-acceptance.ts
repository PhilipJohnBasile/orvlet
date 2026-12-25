// Runs the row 3019 LARA acceptance protocol on the committed fixture and writes the receipt JSON.
// Offline and deterministic: the fixture's gold labels stand in for human labels, no model is called.
//
//   pnpm exec tsx scripts/run-lara-acceptance.ts --out <dir>
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { relative, resolve } from "node:path";
import { evaluateLaraBudgets, type LaraFixture } from "../packages/shared/src/lara-label-budget.ts";

interface FixtureFile {
  readonly name: string;
  readonly items: readonly { readonly id: string; readonly group?: string; readonly judgeProbabilities: readonly number[]; readonly gold: number }[];
}

function argument(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

const fixturePath = resolve(argument("fixture") ?? "tests/fixtures/lara-label-budget.row3019.json");
const out = resolve(argument("out") ?? "docs/parity-workstreams/receipts/w129-20261102/row3019");
const seeds = Number(argument("seeds") ?? 20);
const text = await readFile(fixturePath, "utf8");
const file = JSON.parse(text) as FixtureFile;
const fixture: LaraFixture = {
  name: file.name,
  items: file.items,
  gold: Object.fromEntries(file.items.map((item) => [item.id, item.gold])),
};
const startedAt = new Date().toISOString();
const report = evaluateLaraBudgets(fixture, [0.1, 0.25], seeds);
const body = {
  format: "orvlet.lara-acceptance",
  version: 1,
  startedAt,
  finishedAt: new Date().toISOString(),
  fixture: {
    name: fixture.name,
    path: relative(process.cwd(), fixturePath),
    sha256: createHash("sha256").update(text, "utf8").digest("hex"),
    items: fixture.items.length,
  },
  seeds,
  judge: "committed judge probability vectors; the fixture's gold labels stand in for human labels",
  budgets: report.budgets,
  gate: report.gate,
};
const reportSha256 = createHash("sha256").update(JSON.stringify(body), "utf8").digest("hex");
await mkdir(out, { recursive: true });
await writeFile(resolve(out, "report.json"), `${JSON.stringify({ ...body, reportSha256 }, null, 1)}\n`);
const lines = [`LARA ${fixture.name}: ${fixture.items.length} items, ${seeds} seeds`];
for (const budget of report.budgets) {
  const methods = budget.methods;
  lines.push(
    `${(budget.fraction * 100).toFixed(0)}% (${budget.labels} labels): ` +
      `tau random ${methods.random.tauMean.toFixed(4)}, naive ${methods.naive.tauMean.toFixed(4)}, LARA ${methods.lara.tauMean.toFixed(4)}; ` +
      `ECE ${methods.lara.eceBefore.toFixed(4)} -> ${methods.lara.eceAfter.toFixed(4)} ` +
      `(${(methods.lara.eceRelativeImprovement * 100).toFixed(1)}%); ` +
      `LARA ahead ${budget.laraAheadOfRandom}/${seeds} vs random, ${budget.laraAheadOfNaive}/${seeds} vs naive`,
  );
}
lines.push(`Gate: ${JSON.stringify(report.gate)}`);
lines.push(`Report: ${resolve(out, "report.json")} sha256 ${reportSha256}`);
process.stdout.write(`${lines.join("\n")}\n`);
