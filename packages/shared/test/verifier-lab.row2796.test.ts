// Run with: pnpm exec tsx --test packages/shared/test/verifier-lab.row2796.test.ts
// Verifier lab request, parsing helpers (rows 2796, 2797, 2798, specs/verifier-lab-surface.md).
import assert from "node:assert/strict";
import test from "node:test";
import { trainingRequestSchema } from "../src/train-and-export/protocol.js";
import { parseBandRows, parseGoldJsonl, quoteCommandLine, splitCommandLine, verifierLabResultSchema } from "../src/train-and-export/verifierLabRow2796.js";

const ok = (request: unknown) => trainingRequestSchema.safeParse({ op: "verifierLab", request }).success;

test("the verifier lab op is part of the Train protocol and bounds each action", () => {
  assert.equal(ok({ action: "audit", command: ["/usr/bin/true"], goldPath: "/g.jsonl", maxFalsePositiveRate: 0.1 }), true);
  assert.equal(ok({ action: "audit", command: ["/usr/bin/true"], goldPath: "/g.jsonl" }), false, "the limit has no default");
  assert.equal(ok({ action: "audit", command: [], goldPath: "/g.jsonl", maxFalsePositiveRate: 0.1 }), false);
  assert.equal(ok({ action: "audit", command: ["x"], goldPath: "g.jsonl", maxFalsePositiveRate: 0.1 }), false, "absolute gold path");
  assert.equal(ok({ action: "audit", command: ["x"], goldPath: "/g", maxFalsePositiveRate: 1.5 }), false);
  const check = (name: string) => ({ name, command: ["/bin/x"] });
  assert.equal(ok({ action: "composite", checks: [check("a")], goldPath: "/g", maxFalsePositiveRate: 0.1 }), false, "two checks at least");
  assert.equal(ok({ action: "composite", checks: ["a", "b", "c", "d", "e", "f"].map(check), goldPath: "/g", maxFalsePositiveRate: 0.1 }), false, "five checks at most");
  assert.equal(ok({ action: "composite", checks: [check("a"), check("b")], goldPath: "/g", maxFalsePositiveRate: 0.1 }), true);
  const band = { action: "band", auditId: "0123456789ab", datasetPath: "/d.jsonl", model: "m", k: 4, easyMin: 0.8, hardMax: 0.3 };
  assert.equal(ok(band), true);
  assert.equal(ok({ ...band, auditId: "nope" }), false);
  assert.equal(ok({ ...band, k: 0 }), false);
  assert.equal(ok({ ...band, extra: 1 }), false);
  assert.equal(ok({ action: "list" }), true);
});

test("command lines split without a shell and round-trip through the scorer quoting", () => {
  assert.deepEqual(splitCommandLine(`/usr/bin/python3  /a b/v.py --x "two words" ''`), ["/usr/bin/python3", "/a", "b/v.py", "--x", "two words", ""]);
  assert.throws(() => splitCommandLine('a "b'), /unclosed quote/u);
  assert.deepEqual(splitCommandLine("$HOME `id` ; rm"), ["$HOME", "`id`", ";", "rm"], "no expansion");
  for (const argv of [["/usr/bin/python3", "/tmp/my verifier.py", "$X"], ["a"]]) assert.deepEqual(splitCommandLine(quoteCommandLine(argv)).length === argv.length, true);
  assert.equal(quoteCommandLine(["/bin/x", "a b"]), "/bin/x 'a b'");
  assert.equal(quoteCommandLine(["it's"]), "'it'\\''s'", "POSIX quoting for the scorer's shlex");
});

test("gold and banding datasets parse with line-numbered errors", () => {
  const gold = parseGoldJsonl('{"sample":{"a":1},"label":"good"}\n\n{"id":"x","sample":"s","label":"bad"}\n');
  assert.deepEqual(gold.map((g) => [g.id, g.label]), [["gold-1", "good"], ["x", "bad"]]);
  assert.throws(() => parseGoldJsonl('{"sample":1,"label":"maybe"}'), /line 1/u);
  assert.throws(() => parseGoldJsonl('{"label":"good"}'), /line 1/u);
  assert.throws(() => parseGoldJsonl("nope"), /not JSON/u);
  assert.throws(() => parseGoldJsonl(""), /empty/u);
  const rows = parseBandRows('{"prompt":"1+1","expected":2}\n{"id":"b","prompt":"2+2","completion":"4"}');
  assert.deepEqual(rows.map((r) => r.id), ["row-1", "b"]);
  assert.equal(rows[1]!.raw, '{"id":"b","prompt":"2+2","completion":"4"}');
  assert.throws(() => parseBandRows('{"prompt":"a","id":"x"}\n{"prompt":"b","id":"x"}'), /twice/u);
  assert.throws(() => parseBandRows('{"nope":1}'), /needs a "prompt"/u);
});

test("the result schema is strict", () => {
  assert.equal(verifierLabResultSchema.safeParse({ networkDenied: true }).success, true);
  assert.equal(verifierLabResultSchema.safeParse({ networkDenied: true, surprise: 1 }).success, false);
});
