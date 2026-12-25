// Original clean-room task set. Each fixture is a tiny CommonJS module with node:test suites.
import type { MultiTurnTask } from "./types.js";

const slugBase = `module.exports.slugify = function slugify(s) {
  return s.toLowerCase().trim().replace(/\\s+/g, "-");
};
`;
const slugV1 = `module.exports.slugify = function slugify(s) {
  return s.toLowerCase().trim().replace(/[^a-z0-9\\s-]/g, "").replace(/\\s+/g, "-");
};
`;
const slugV2 = `function slugify(s, opts = {}) {
  console.error("debug", s);
  let out = s.toLowerCase().trim().replace(/[^a-z0-9\\s-]/g, "").replace(/\\s+/g, "-");
  if (opts.maxLength) out = out.slice(0, opts.maxLength);
  return out;
}
module.exports.slugify = slugify;
`;
const slugV3 = `function slugify(s, opts = {}) {
  let out = s.toLowerCase().trim().replace(/[^a-z0-9\\s-]/g, "").replace(/\\s+/g, "-");
  if (opts.maxLength) out = out.slice(0, opts.maxLength).replace(/-+$/g, "");
  return out;
}
module.exports.slugify = slugify;
`;
const slugV4 = `${slugV3}module.exports.unslugify = function unslugify(s) {
  return s.replace(/-/g, " ");
};
`;
const t = (name: string, body: string) => `test(${JSON.stringify(name)}, () => {\n  ${body}\n});\n`;
const head = (mod: string) => `const test = require("node:test");\nconst assert = require("node:assert");\nconst m = require(${JSON.stringify(mod)});\n`;

const slugTask: MultiTurnTask = {
  id: "slugify-evolving",
  title: "String helper: request, follow-up, correction, scope change",
  files: {
    "slug.js": slugBase,
    "base.test.js": head("./slug.js") + t("lowercases and hyphenates", 'assert.strictEqual(m.slugify("Hello World"), "hello-world");'),
  },
  turns: [
    {
      intent: "request",
      message: "slugify should drop punctuation such as commas and exclamation marks.",
      acceptance: { "t1.test.js": head("./slug.js") + t("drops punctuation", 'assert.strictEqual(m.slugify("Hello, World!"), "hello-world");') },
      present: [],
      absent: [],
    },
    {
      intent: "followup",
      message: "Nice. Now let callers pass { maxLength } as a second argument to cut the result.",
      acceptance: { "t2.test.js": head("./slug.js") + t("honors maxLength", 'assert.strictEqual(m.slugify("abcdef", { maxLength: 3 }), "abc");') },
      present: [{ file: "slug.js", text: "maxLength" }],
      absent: [],
    },
    {
      intent: "correction",
      message: "Two problems: remove the console output you left in, and a cut must not end with a hyphen.",
      acceptance: { "t3.test.js": head("./slug.js") + t("no trailing hyphen after cut", 'assert.strictEqual(m.slugify("hello world", { maxLength: 6 }), "hello");') },
      present: [],
      absent: [{ file: "slug.js", text: "console." }],
    },
    {
      intent: "scope-change",
      message: "Also export unslugify that turns hyphens back into spaces. Keep everything else working.",
      acceptance: { "t4.test.js": head("./slug.js") + t("unslugify", 'assert.strictEqual(m.unslugify("a-b-c"), "a b c");') },
      present: [{ file: "slug.js", text: "unslugify" }],
      absent: [{ file: "slug.js", text: "console." }],
    },
  ],
  reference: [{ "slug.js": slugV1 }, { "slug.js": slugV2 }, { "slug.js": slugV3 }, { "slug.js": slugV4 }],
};

const cartBase = `module.exports.total = function total(items) {
  return items.reduce((sum, i) => sum + i.price * i.qty, 0);
};
`;
const cartV1 = `module.exports.total = function total(items, opts = {}) {
  const sub = items.reduce((sum, i) => sum + i.price * i.qty, 0);
  return opts.code === "SAVE10" ? sub * 0.9 : sub;
};
`;
const cartV2 = `module.exports.total = function total(items, opts = {}) {
  const sub = items.reduce((sum, i) => sum + i.price * i.qty, 0);
  const discounted = opts.code === "SAVE10" ? sub * 0.9 : sub;
  return opts.tax ? discounted * (1 + opts.tax) : discounted;
};
`;
const cartV3 = `module.exports.total = function total(items, opts = {}) {
  const sub = items.reduce((sum, i) => sum + i.price * i.qty, 0);
  let discount = opts.code === "SAVE10" ? sub * 0.1 : 0;
  if (discount > 20) discount = 20;
  const discounted = sub - discount;
  return opts.tax ? discounted * (1 + opts.tax) : discounted;
};
`;
const items = '[{ price: 50, qty: 2 }, { price: 10, qty: 1 }]';
const cartTask: MultiTurnTask = {
  id: "cart-evolving",
  title: "Pricing function: discount, tax option, discount cap",
  files: {
    "cart.js": cartBase,
    "base.test.js": head("./cart.js") + t("sums lines", `assert.strictEqual(m.total(${items}), 110);`),
  },
  turns: [
    {
      intent: "request",
      message: "Support the coupon code SAVE10 as { code } in a second argument; it takes 10 percent off.",
      acceptance: { "t1.test.js": head("./cart.js") + t("SAVE10 takes ten percent", `assert.strictEqual(m.total(${items}, { code: "SAVE10" }), 99);`) },
      present: [{ file: "cart.js", text: "SAVE10" }],
      absent: [],
    },
    {
      intent: "followup",
      message: "Add an optional { tax } rate applied after the discount.",
      acceptance: { "t2.test.js": head("./cart.js") + t("tax after discount", `assert.ok(Math.abs(m.total(${items}, { code: "SAVE10", tax: 0.1 }) - 108.9) < 1e-9);`) },
      present: [{ file: "cart.js", text: "tax" }],
      absent: [],
    },
    {
      intent: "scope-change",
      message: "Business rule change: a coupon may never take off more than 20 in total. Keep the rest as is.",
      acceptance: {
        "t3.test.js": head("./cart.js") + t("discount capped at 20", 'assert.strictEqual(m.total([{ price: 500, qty: 1 }], { code: "SAVE10" }), 480);'),
      },
      present: [],
      absent: [],
    },
  ],
  reference: [{ "cart.js": cartV1 }, { "cart.js": cartV2 }, { "cart.js": cartV3 }],
};

export const MULTI_TURN_TASKS: readonly MultiTurnTask[] = [slugTask, cartTask];
