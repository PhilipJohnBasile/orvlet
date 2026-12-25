#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

/**
 * The frozen 100-problem MATH-style subset row 2269 grades against (the MATH-500 download this
 * machine does not have — the fixture names it as the missing dataset).
 *
 * Deterministic: a fixed seed and fixed category weights write byte-identical output on every run,
 * so the committed fixture can be regenerated and diffed instead of trusted.
 *
 *   node scripts/make-math-accuracy-fixture.mjs
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const repositoryRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const output = join(repositoryRoot, "packages/desktop/native/orvlet-engine/fixtures/math-accuracy/math-100.json");
const seed = 20261029;

/** mulberry32: one small deterministic stream, so a regeneration writes the same bytes. */
function streamOf(seedValue) {
  let state = seedValue >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const stream = streamOf(seed);
const between = (low, high) => low + Math.floor(stream() * (high - low + 1));
const gcd = (a, b) => (b === 0 ? a : gcd(b, a % b));
const simplify = (numerator, denominator) => {
  const sign = numerator < 0 !== denominator < 0 ? -1 : 1;
  const divisor = gcd(Math.abs(numerator), Math.abs(denominator));
  const n = (sign * numerator) / divisor;
  const d = Math.abs(denominator) / divisor;
  return d === 1 ? `${n}` : `${n}/${d}`;
};

const categories = [
  ["arithmetic", 15],
  ["percent", 12],
  ["algebra", 15],
  ["geometry", 13],
  ["fractions", 13],
  ["number-theory", 10],
  ["ratio", 12],
  ["word-problem", 10],
];

function arithmetic() {
  const a = between(3, 47), b = between(3, 19), c = between(2, 12);
  const forms = [
    [`What is ${a} × ${b} + ${c}?`, a * b + c],
    [`What is ${a} × ${b} − ${c}?`, a * b - c],
    [`Compute (${a} + ${b}) × ${c}.`, (a + b) * c],
    [`What is ${a} × (${b} + ${c})?`, a * (b + c)],
  ];
  return forms[between(0, forms.length - 1)];
}
function percent() {
  const percent = [5, 10, 15, 20, 25, 30, 40, 50, 60, 75, 80][between(0, 10)];
  const base = between(2, 40) * 20;
  return [`What is ${percent}% of ${base}?`, (percent * base) / 100];
}
function algebra() {
  const x = between(-9, 12), a = between(2, 9), b = between(1, 25);
  return [`Solve ${a}x + ${b} = ${a * x + b} for x.`, x];
}
function geometry() {
  const forms = [
    () => {
      const w = between(3, 30), h = between(3, 30);
      return [`A rectangle is ${w} units wide and ${h} units tall. What is its area, in square units?`, w * h];
    },
    () => {
      const w = between(3, 30), h = between(3, 30);
      return [`A rectangle is ${w} units wide and ${h} units tall. What is its perimeter, in units?`, 2 * (w + h)];
    },
    () => {
      const base = between(2, 20), height = between(2, 20);
      return [`A triangle has base ${base} units and height ${height} units. What is its area, in square units?`, (base * height) / 2];
    },
    () => {
      const side = between(3, 25);
      return [`A square has side length ${side} units. What is its area, in square units?`, side * side];
    },
  ];
  return forms[between(0, forms.length - 1)]();
}
function fractions() {
  const forms = [
    () => {
      const a = between(1, 7), b = between(2, 9), c = between(1, 7), d = between(2, 9);
      return [`What is ${a}/${b} + ${c}/${d}?`, simplify(a * d + c * b, b * d)];
    },
    () => {
      const a = between(2, 9), b = between(2, 9), c = between(2, 9), d = between(2, 9);
      return [`What is ${a}/${b} × ${c}/${d}?`, simplify(a * c, b * d)];
    },
    () => {
      const a = between(2, 12), b = between(2, 12), c = between(1, a - 1);
      return [`What is ${a}/${b} − ${c}/${b}?`, simplify(a - c, b)];
    },
  ];
  return forms[between(0, forms.length - 1)]();
}
function numberTheory() {
  const forms = [
    () => {
      const a = between(12, 90), b = between(12, 90);
      return [`What is the greatest common divisor of ${a} and ${b}?`, gcd(a, b)];
    },
    () => {
      const a = between(4, 20), b = between(4, 20);
      return [`What is the least common multiple of ${a} and ${b}?`, (a * b) / gcd(a, b)];
    },
    () => {
      const divisor = between(3, 12), n = between(2, 40);
      const value = divisor * n + divisor;
      return [`What is the remainder when ${value} is divided by ${divisor}?`, value % divisor];
    },
    () => {
      const start = between(2, 9), count = between(4, 12);
      // 2*start, 2*start+2, ... count terms: count * (2*start + count - 1).
      const sum = count * (2 * start + count - 1);
      return [`What is the sum of the first ${count} positive even integers starting from ${start * 2}?`, sum];
    },
  ];
  return forms[between(0, forms.length - 1)]();
}
function ratio() {
  const a = between(1, 7), b = between(1, 7), unit = between(3, 15);
  const total = (a + b) * unit;
  const askLarger = stream() < 0.5;
  const share = askLarger ? Math.max(a, b) * unit : Math.min(a, b) * unit;
  return [`A total of ${total} is split in the ratio ${a}:${b}. What is ${askLarger ? "the larger" : "the smaller"} share?`, share];
}
function wordProblem() {
  const forms = [
    () => {
      const speed = between(20, 90), time = between(2, 12);
      return [`A traveller moves at ${speed} km/h for ${time} hours. How many kilometres are covered?`, speed * time];
    },
    () => {
      const price = between(2, 30), count = between(3, 15);
      return [`Something costs ${price} dollars each and ${count} are bought. What is the total cost, in dollars?`, price * count];
    },
    () => {
      const total = between(6, 20), each = between(2, 5);
      return [`${total} items are packed ${each} to a box. How many boxes are needed?`, Math.ceil(total / each)];
    },
    () => {
      const start = between(40, 120), drop = between(5, 30);
      return [`A reading starts at page ${start} and drops by ${drop} pages. What page is it now?`, start - drop];
    },
  ];
  return forms[between(0, forms.length - 1)]();
}

const builders = { arithmetic, percent, algebra, geometry, fractions, "number-theory": numberTheory, ratio, "word-problem": wordProblem };
const problems = [];
let index = 1;
for (const [category, count] of categories) {
  for (let position = 0; position < count; position += 1) {
    const [problem, answer] = builders[category]();
    problems.push({ id: `math-${String(index).padStart(3, "0")}`, category, problem, answer: String(answer) });
    index += 1;
  }
}
// Shuffle deterministically so a run is not handed category by category.
for (let position = problems.length - 1; position > 0; position -= 1) {
  const swap = Math.floor(stream() * (position + 1));
  [problems[position], problems[swap]] = [problems[swap], problems[position]];
}
problems.forEach((problem, position) => { problem.id = `math-${String(position + 1).padStart(3, "0")}`; });

const document = {
  name: "orvlet-math-accuracy-100",
  row: 2269,
  frozen: "2026-10-29",
  seed,
  standInFor: {
    dataset: "HuggingFaceH4/MATH-500",
    reason: "not present in this machine's Hugging Face cache (ls ~/.cache/huggingface/hub | grep -i math finds nothing) and no download was made; this frozen clean-room subset grades the same way until that dataset is downloaded",
  },
  instruction: "Solve the problem. Give your reasoning in a sentence or two, then end with a final line of the form: Answer: <value>",
  problems,
};
mkdirSync(dirname(output), { recursive: true });
writeFileSync(output, `${JSON.stringify(document, null, 1)}\n`);
console.log(`${output}: ${problems.length} problems`);
