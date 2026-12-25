// Deterministic generator for the row 3019 LARA fixture (specs/lara-label-budget.md).
//
// The fixture is synthetic: 10 systems x 30 topics, three relevance grades (0, 1, 2), and a judge
// whose probability vector is a noisy, per-grade-biased reading of the item's latent quality. It
// exercises the selection and calibration mechanics; it is not a model benchmark and no paper
// number is copied. Run with:
//   pnpm exec tsx scripts/generate-lara-fixture.ts [--seed 1] [--out tests/fixtures/lara-label-budget.row3019.json]
import { writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { LaraFixture, LaraItem } from "../packages/shared/src/lara-label-budget.ts";

export const LARA_FIXTURE_FORMAT = "orvlet.lara-fixture";
export const LARA_FIXTURE_VERSION = 1;

interface FixtureFile {
  readonly format: string;
  readonly version: number;
  readonly name: string;
  readonly description: string;
  readonly generator: { readonly script: string; readonly seed: number };
  readonly grades: number;
  readonly groups: readonly string[];
  readonly items: readonly (LaraItem & { readonly gold: number })[];
}

/** mulberry32: a small deterministic PRNG so the committed fixture is reproducible. */
export function createRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

function normal(random: () => number): number {
  // Box-Muller; both uniforms are clamped away from zero.
  const first = Math.max(random(), Number.EPSILON);
  const second = random();
  return Math.sqrt(-2 * Math.log(first)) * Math.cos(2 * Math.PI * second);
}

function softmax(logits: readonly number[]): number[] {
  const maximum = Math.max(...logits);
  const exps = logits.map((logit) => Math.exp(logit - maximum));
  const total = exps.reduce((sum, value) => sum + value, 0);
  return exps.map((value) => value / total);
}

/** Standard normal CDF (Abramowitz-Stegun 7.1.26 on erfc); accurate to ~1e-7 here. */
function normalCdf(value: number): number {
  const x = Math.abs(value) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * x);
  const erf =
    1 -
    ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) *
      t *
      Math.exp(-x * x);
  return value >= 0 ? 0.5 * (1 + erf) : 0.5 * (1 - erf);
}

const SYSTEMS = 10;
const TOPICS = 30;
const SYSTEM_SPREAD = 0.6;
const TOPIC_SPREAD = 0.6;
const ITEM_NOISE = 1.1;
// Two difficulty populations: the judge observes an easy item sharply and a hard item weakly. The
// judge vector carries that uncertainty, so labeling a hard item resolves more of the system mean.
const EASY_JUDGE_NOISE = 0.4;
const HARD_JUDGE_NOISE = 2.0;
const HARD_ITEM_SHARE = 0.35;
// The judge is a biased reading of the Bayes posterior over grades. A calibration of the form
// softmax(temperature * log(p) + bias) can undo this exactly, which is what LARA assumes.
const JUDGE_SHARPNESS = 0.35;
const JUDGE_BIAS = [0.8, -0.4, -0.2] as const;

/** The same DGP parameters as the design worked out for the row; only `seed` changes the draw. */
export function generateLaraFixture(seed: number): { file: FixtureFile; fixture: LaraFixture } {
  const random = createRandom(seed);
  const items: (LaraItem & { gold: number })[] = [];
  const gold: Record<string, number> = {};
  const priorVariance = ((2 * SYSTEM_SPREAD) ** 2) / 12 + TOPIC_SPREAD ** 2 + ITEM_NOISE ** 2;
  for (let system = 0; system < SYSTEMS; system += 1) {
    const systemQuality = -SYSTEM_SPREAD + (2 * SYSTEM_SPREAD * system) / (SYSTEMS - 1);
    for (let topic = 0; topic < TOPICS; topic += 1) {
      const quality = systemQuality + normal(random) * TOPIC_SPREAD + normal(random) * ITEM_NOISE;
      const grade = quality < 0 ? 0 : quality < 1 ? 1 : 2;
      const judgeNoise = random() < HARD_ITEM_SHARE ? HARD_JUDGE_NOISE : EASY_JUDGE_NOISE;
      const observed = quality + normal(random) * judgeNoise;
      // Bayes posterior over the three grade intervals given this item's noisy observation.
      const mean = observed * (priorVariance / (priorVariance + judgeNoise ** 2));
      const posteriorSd = Math.sqrt((priorVariance * judgeNoise ** 2) / (priorVariance + judgeNoise ** 2));
      const zero = normalCdf((0 - mean) / posteriorSd);
      const two = 1 - normalCdf((1 - mean) / posteriorSd);
      const one = Math.max(0, 1 - zero - two);
      const posterior = [zero, one, two];
      const probabilities = softmax(
        posterior.map((value, index) => JUDGE_SHARPNESS * Math.log(Math.max(value, 1e-9)) + JUDGE_BIAS[index]!),
      ).map((value) => Math.round(value * 1e6) / 1e6);
      const item = {
        id: `s${system}t${topic}`,
        group: `s${system}`,
        judgeProbabilities: probabilities,
        gold: grade,
      };
      items.push(item);
      gold[item.id] = grade;
    }
  }
  const file: FixtureFile = {
    format: LARA_FIXTURE_FORMAT,
    version: LARA_FIXTURE_VERSION,
    name: `lara-synthetic-${SYSTEMS}x${TOPICS}`,
    description:
      "Synthetic graded-relevance fixture for the LARA budget loop: 10 systems x 30 topics, three grades, and a judge whose probabilities are a sharpness- and bias-distorted reading of the Bayes posterior over grades. Generated locally; no model and no paper data.",
    generator: { script: "scripts/generate-lara-fixture.ts", seed },
    grades: 3,
    groups: Array.from({ length: SYSTEMS }, (_, index) => `s${index}`),
    items,
  };
  return { file, fixture: { name: file.name, items, gold } };
}

function argument(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

const invokedDirectly = process.argv[1]?.endsWith("generate-lara-fixture.ts") ?? false;
if (invokedDirectly) {
  const seed = Number(argument("seed") ?? 1);
  if (!Number.isInteger(seed) || seed < 1) {
    process.stderr.write("--seed must be a positive integer.\n");
    process.exit(2);
  }
  const out = resolve(
    argument("out") ?? resolve(dirname(fileURLToPath(import.meta.url)), "..", "tests/fixtures/lara-label-budget.row3019.json"),
  );
  const { file } = generateLaraFixture(seed);
  await writeFile(out, `${JSON.stringify(file, null, 1)}\n`);
  process.stdout.write(`${out}\n`);
}
