// The built-in repository of `orvlet eval --shootout` and its five tasks (specs/coding-shootout.md). Plain ESM
// JavaScript with the Node test runner: no install step, no network. Each task has a prompt and a check that
// decides whether the repository is in the wanted state after the agent ran.
export interface ShootoutTask {
  id: "fix-bug" | "add-feature" | "refactor" | "write-tests" | "diagnose-build";
  prompt: string;
  /** Files written after the agent ran and before the check (hidden acceptance tests). */
  hiddenFiles?: Record<string, string>;
  /** Shell-free command run in the repository; exit 0 means the task passed. */
  check: string[];
  /** Extra condition on the final repository, checked after the command passes. */
  extra?: "single-clamp" | "three-tests";
}

export const FIXTURE_FILES: Record<string, string> = {
  "package.json": '{ "name": "shootout-repo", "type": "module", "private": true, "scripts": { "test": "node --test tests/", "build": "node build.js" } }\n',
  "src/stats.js": `export function mean(values) {
  return values.reduce((a, b) => a + b, 0) / values.length;
}

// The median of a list of numbers.
export function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted[mid];
}
`,
  "src/slug.js": `export function slugify(text) {
  return text.toLowerCase().trim().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}
`,
  "src/range.js": `function clamp(n, lo, hi) {
  return Math.min(Math.max(n, lo), hi);
}
export function pct(n) {
  return clamp(n, 0, 100);
}
`,
  "src/volume.js": `function clamp(n, lo, hi) {
  return Math.min(Math.max(n, lo), hi);
}
export function volume(n) {
  return clamp(n, 0, 11);
}
`,
  "src/opacity.js": `function clamp(n, lo, hi) {
  return Math.min(Math.max(n, lo), hi);
}
export function opacity(n) {
  return clamp(n, 0, 1);
}
`,
  "src/format.js": `export function formatPrice(cents) {
  return "$" + (cents / 100).toFixed(2);
}
`,
  "build.js": `import { formatPrice } from "./src/formater.js";
import { mean } from "./src/stats.js";
console.log("build ok", formatPrice(1999), mean([1, 2, 3]));
`,
  "tests/stats.test.js": `import test from "node:test";
import assert from "node:assert/strict";
import { mean, median } from "../src/stats.js";

test("mean", () => assert.equal(mean([1, 2, 3]), 2));
test("median of an odd list", () => assert.equal(median([3, 1, 2]), 2));
test("median of an even list is the middle pair average", () => assert.equal(median([4, 1, 3, 2]), 2.5));
`,
  "tests/range.test.js": `import test from "node:test";
import assert from "node:assert/strict";
import { pct } from "../src/range.js";
import { volume } from "../src/volume.js";
import { opacity } from "../src/opacity.js";

test("clamps", () => {
  assert.equal(pct(150), 100);
  assert.equal(volume(-3), 0);
  assert.equal(opacity(0.4), 0.4);
});
`,
};

export const SHOOTOUT_TASKS: readonly ShootoutTask[] = [
  {
    id: "fix-bug",
    prompt: "The test suite fails: median() in src/stats.js is wrong for lists with an even number of items. Fix the bug in the source (do not change the tests) and run `node --test tests/` to confirm.",
    check: ["node", "--test", "tests/"],
  },
  {
    id: "add-feature",
    prompt: "Add and export a function percentile(values, p) to src/stats.js. p is 0..100; it returns the linear-interpolated percentile of the numbers (percentile(v, 50) equals median(v) once median is correct, percentile(v, 0) is the minimum, percentile(v, 100) the maximum).",
    hiddenFiles: {
      "tests/percentile.check.test.js": `import test from "node:test";
import assert from "node:assert/strict";
import { percentile } from "../src/stats.js";
test("percentile", () => {
  assert.equal(percentile([1, 2, 3, 4], 0), 1);
  assert.equal(percentile([1, 2, 3, 4], 100), 4);
  assert.equal(percentile([1, 2, 3, 4], 50), 2.5);
  assert.equal(percentile([10, 20, 30], 50), 20);
  assert.equal(percentile([0, 10], 25), 2.5);
});
`,
    },
    check: ["node", "--test", "tests/percentile.check.test.js"],
  },
  {
    id: "refactor",
    prompt: "src/range.js, src/volume.js and src/opacity.js each define their own clamp(). Refactor: create src/util.js exporting clamp, make the three files import it, and leave exactly one definition of clamp in src/. Behaviour must not change; run `node --test tests/`.",
    check: ["node", "--test", "tests/range.test.js"],
    extra: "single-clamp",
  },
  {
    id: "write-tests",
    prompt: "src/slug.js has no tests. Write tests/slug.test.js with at least three test cases for slugify using node:test and node:assert/strict, and make sure they pass with `node --test tests/slug.test.js`.",
    check: ["node", "--test", "tests/slug.test.js"],
    extra: "three-tests",
  },
  {
    id: "diagnose-build",
    prompt: "`node build.js` fails. Find out why and fix it with the smallest change, then confirm `node build.js` prints 'build ok'.",
    check: ["node", "build.js"],
  },
];
