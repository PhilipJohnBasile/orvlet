// A fixed, single-turn coding task set for the tool-profile comparison (row 1983,
// specs/harness-tool-profile-row1983.md "Measured comparison"). Each task is a tiny CommonJS module
// with a hidden node:test acceptance file; the same set runs under every tool profile.
import type { MultiTurnTask } from "../eval-multi-turn/types.js";

const test = (name: string, body: string): string => `const t = require("node:test");\nconst a = require("node:assert");\nconst m = require("./mod.js");\nt(${JSON.stringify(name)}, () => {\n  ${body}\n});\n`;
const base = (body: string): Record<string, string> => ({ "mod.js": body });

function task(id: string, prompt: string, files: Record<string, string>, acceptance: Record<string, string>): MultiTurnTask {
  return {
    id,
    title: id,
    files,
    turns: [{ intent: "request", message: prompt, acceptance, present: [], absent: [] }],
    reference: [{}],
  };
}

export const PROFILE_BENCH_TASKS: readonly MultiTurnTask[] = [
  task(
    "slugify",
    "Implement slugify(s, opts) in mod.js: lowercase, trim, drop punctuation, collapse whitespace runs to single hyphens, and with opts.maxLength cut the result without a trailing hyphen. Export it as module.exports.slugify.",
    base('module.exports.slugify = function slugify(s) {\n  return s;\n};\n'),
    {
      "slug.test.js": test("slugify", [
        'a.strictEqual(m.slugify("Hello, World!"), "hello-world");',
        'a.strictEqual(m.slugify("abcdef", { maxLength: 3 }), "abc");',
        'a.strictEqual(m.slugify("hello world", { maxLength: 6 }), "hello");',
      ].join("\n  ")),
    },
  ),
  task(
    "cart",
    "Implement total(items, opts) in mod.js: sum price*qty; opts.code SAVE10 takes 10 percent off; opts.tax adds that rate after the discount; the discount is capped at 20. Keep the existing export name total.",
    base('module.exports.total = function total(items) {\n  return items.reduce((sum, i) => sum + i.price * i.qty, 0);\n};\n'),
    {
      "cart.test.js": test("cart", [
        'const items = [{ price: 50, qty: 2 }, { price: 10, qty: 1 }];',
        'a.strictEqual(m.total(items), 110);',
        'a.strictEqual(m.total(items, { code: "SAVE10" }), 99);',
        'a.ok(Math.abs(m.total(items, { code: "SAVE10", tax: 0.1 }) - 108.9) < 1e-9);',
        'a.strictEqual(m.total([{ price: 300, qty: 1 }], { code: "SAVE10" }), 280);',
      ].join("\n  ")),
    },
  ),
  task(
    "ranges",
    "Implement parseRange(text) in mod.js: parse a list like \"1-3,5,7-8\" into the ascending integer array [1,2,3,5,7,8]. Ignore surrounding spaces, reject a reversed range (throw), and export it as module.exports.parseRange.",
    base("module.exports.parseRange = function parseRange() {\n  return [];\n};\n"),
    {
      "ranges.test.js": test("ranges", [
        'a.deepStrictEqual(m.parseRange("1-3,5,7-8"), [1, 2, 3, 5, 7, 8]);',
        'a.deepStrictEqual(m.parseRange(" 4 , 6-7 "), [4, 6, 7]);',
        'a.throws(() => m.parseRange("5-2"));',
      ].join("\n  ")),
    },
  ),
  task(
    "wordcount",
    "Implement countWords(text) in mod.js: return an object mapping each lowercased word (letters and digits, punctuation separates words) to how often it appears. Export it as module.exports.countWords.",
    base("module.exports.countWords = function countWords() {\n  return {};\n};\n"),
    {
      "words.test.js": test("words", [
        'a.deepStrictEqual(m.countWords("One, two! one"), { one: 2, two: 1 });',
        'a.deepStrictEqual(m.countWords(""), {});',
      ].join("\n  ")),
    },
  ),
];
