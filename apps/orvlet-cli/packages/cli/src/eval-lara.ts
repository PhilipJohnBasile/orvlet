// `orvlet eval --lara <fixture.json>` (specs/lara-label-budget.md, row 3019): runs the calibrated
// active-labelling acceptance protocol on a committed fixture. Offline, deterministic and read-only
// outside the report: the fixture's gold labels stand in for the human labels, so no model is called.
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { RunContext } from "@orvlet/shared-types";
import { formatExperimentJsonLine } from "@orvlet/shared/evaluation-experiment-protocol";
import { evaluateLaraBudgets, type LaraFixture } from "@orvlet/shared/lara-label-budget";
import { CLI_VERSION } from "./cli-version.js";
import { sha256Text } from "./eval-experiment-report.js";

export const LARA_REPORT_FORMAT = "orvlet.lara-budget";

class LaraRefusal extends Error {}

interface FixtureFile {
  readonly format?: string;
  readonly version?: number;
  readonly name?: string;
  readonly items?: readonly { readonly id?: string; readonly group?: string; readonly judgeProbabilities?: readonly number[]; readonly gold?: number }[];
}

function parseFixture(path: string, text: string): { fixture: LaraFixture; sha256: string; format: string } {
  let raw: FixtureFile;
  try {
    raw = JSON.parse(text) as FixtureFile;
  } catch {
    throw new LaraRefusal(`The LARA fixture ${path} is not JSON.`);
  }
  if (raw.format !== "orvlet.lara-fixture" || raw.version !== 1) {
    throw new LaraRefusal(`The LARA fixture ${path} must use format "orvlet.lara-fixture" and version 1.`);
  }
  if (!Array.isArray(raw.items) || raw.items.length < 2) throw new LaraRefusal("The LARA fixture needs at least two items.");
  const gold: Record<string, number> = {};
  const items = raw.items.map((item, index) => {
    if (typeof item.id !== "string" || item.id.length === 0) throw new LaraRefusal(`Item ${index} has no id.`);
    if (!Array.isArray(item.judgeProbabilities) || item.judgeProbabilities.length < 2) {
      throw new LaraRefusal(`Item ${item.id} needs a judge probability vector.`);
    }
    if (!Number.isInteger(item.gold)) throw new LaraRefusal(`Item ${item.id} needs an integer gold grade.`);
    if (gold[item.id] !== undefined) throw new LaraRefusal(`Item ${item.id} is not unique.`);
    gold[item.id] = item.gold!;
    return {
      id: item.id,
      ...(item.group === undefined ? {} : { group: item.group }),
      judgeProbabilities: item.judgeProbabilities,
    };
  });
  return {
    fixture: { name: raw.name ?? path, items, gold },
    sha256: sha256Text(text),
    format: raw.format,
  };
}

function numberArgument(values: readonly string[], name: string, fallback: readonly number[]): number[] {
  if (values.length === 0) return [...fallback];
  const parsed = values.map((value) => Number(value));
  if (parsed.some((value) => !Number.isFinite(value))) throw new LaraRefusal(`--${name} must be a number.`);
  return parsed;
}

export async function runLaraCommand(input: {
  ctx: RunContext;
  cwd: string;
  lara: string;
  budgets?: readonly string[];
  seeds?: string;
  out?: string;
  json: boolean;
}): Promise<number> {
  try {
    const path = resolve(input.cwd, input.lara);
    const text = await readFile(path, "utf8").catch(() => {
      throw new LaraRefusal(`The LARA fixture ${path} could not be read.`);
    });
    const { fixture, sha256 } = parseFixture(path, text);
    const budgets = numberArgument(input.budgets ?? [], "budget", [0.1, 0.25]);
    if (budgets.some((value) => !(value > 0 && value < 1))) throw new LaraRefusal("Each --budget must be a fraction between 0 and 1.");
    const seeds = input.seeds === undefined ? 20 : Number(input.seeds);
    if (!Number.isInteger(seeds) || seeds < 1) throw new LaraRefusal("--seeds must be a positive integer.");
    const started = Date.now();
    const report = evaluateLaraBudgets(fixture, budgets, seeds);
    const body = {
      format: LARA_REPORT_FORMAT,
      version: 1,
      createdAt: new Date().toISOString(),
      cliVersion: CLI_VERSION,
      startedAt: new Date(started).toISOString(),
      fixture: { name: fixture.name, path, sha256, items: fixture.items.length },
      judge: "committed judge probability vectors; the fixture's gold labels stand in for human labels",
      budgets: report.budgets,
      gate: report.gate,
      notes: [
        "The baselines select labels by random or raw-margin order and use the raw judge argmax for unlabeled items.",
        "naive-coverage is a stronger diagnostic baseline: the same raw-margin order with the group coverage floor and the calibration applied.",
        "No model, network or clock-dependent input is used; the run is reproducible from the fixture.",
      ],
    };
    const reportSha256 = sha256Text(JSON.stringify(body));
    const out = resolve(input.cwd, input.out ?? `lara-${fixture.name.replace(/[^A-Za-z0-9._-]+/gu, "_")}.json`);
    await writeFile(out, `${JSON.stringify({ ...body, reportSha256 }, null, 2)}\n`);
    if (input.json) {
      input.ctx.stdout.write(formatExperimentJsonLine({ type: "lara-finished", report: out, reportSha256, gate: report.gate }));
    } else {
      const lines = [`LARA ${fixture.name}: ${fixture.items.length} items, ${seeds} seeds, fixture sha256 ${sha256.slice(0, 12)}…`];
      for (const budget of report.budgets) {
        const methods = budget.methods;
        lines.push(
          `${(budget.fraction * 100).toFixed(0)}% (${budget.labels} labels): ` +
            `tau random ${methods.random.tauMean.toFixed(3)}, naive ${methods.naive.tauMean.toFixed(3)}, LARA ${methods.lara.tauMean.toFixed(3)}; ` +
            `ECE ${methods.lara.eceBefore.toFixed(3)} -> ${methods.lara.eceAfter.toFixed(3)} ` +
            `(${(methods.lara.eceRelativeImprovement * 100).toFixed(1)}% better); ` +
            `LARA ahead in ${budget.laraAheadOfRandom}/${seeds} vs random and ${budget.laraAheadOfNaive}/${seeds} vs naive`,
        );
      }
      const failed = Object.entries(report.gate).filter(([, value]) => !value).map(([name]) => name);
      lines.push(failed.length === 0 ? "Gate: all four acceptance checks pass." : `Gate: not met (${failed.join(", ")}).`);
      lines.push(`Report: ${out}`);
      input.ctx.stdout.write(`${lines.join("\n")}\n`);
    }
    return 0;
  } catch (error) {
    if (!(error instanceof LaraRefusal)) throw error;
    input.ctx.stderr.write(`Error: ${error.message}\n`);
    if (input.json) input.ctx.stdout.write(formatExperimentJsonLine({ type: "error", message: error.message, exitCode: 2 }));
    return 2;
  }
}
