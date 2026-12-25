// Run with: pnpm exec tsx --test tests/taste-profile.row3091.test.ts
// Rows 3091 and 3092 (specs/taste-profile.md): learning from accept, reject and edit decisions, applying the profile,
// pause and reset, no stored text, and the reviewed import/export of a profile. Pure functions, real inputs.
import assert from "node:assert/strict";
import test from "node:test";
import {
  applyTasteImport, composeTasteInstructions, exportTasteProfile, learnFromTasteSignal, parseTasteImport, previewTasteImport,
  resolveTastePreferences, tasteOutputFromToolInput, tasteSignalsFromMessageEdit, type TasteProfileSettings, type TasteSignal,
} from "../packages/shared/src/index.ts";

const NOW = new Date("2026-11-05T12:00:00Z");
const single = "const a = 'x';\nconst b = 'y';\nconst c = 'z';\n";
const double = 'const a = "x";\nconst b = "y";\nconst c = "z";\n';
const learn = (profile: TasteProfileSettings | undefined, ...signals: TasteSignal[]) => signals.reduce((current, signal) => learnFromTasteSignal(current, signal, NOW), profile);

test("accepting single-quote code three times forms a preference; rejecting double-quote code reinforces it", () => {
  let profile = learn(undefined, { kind: "accept", language: "ts", text: single }, { kind: "accept", language: "ts", text: single });
  assert.deepEqual(resolveTastePreferences(profile).filter((p) => p.id === "js:quotes"), [], "two decisions are below the threshold");
  profile = learn(profile, { kind: "accept", language: "ts", text: single });
  const quotes = resolveTastePreferences(profile).find((p) => p.id === "js:quotes");
  assert.equal(quotes?.text, "In TypeScript and JavaScript, write string literals with single quotes.");
  assert.equal(quotes?.source, "learned");
  const rejected = learn(undefined, ...[1, 2, 3].map(() => ({ kind: "reject" as const, language: "ts", text: double })));
  assert.equal(resolveTastePreferences(rejected).length, 0, "rejections alone name what to avoid, not what to prefer");
  const both = learn(rejected, ...[1, 2, 3].map(() => ({ kind: "accept" as const, language: "ts", text: single })));
  assert.equal(resolveTastePreferences(both).find((p) => p.id === "js:quotes")?.weight, 3);
});

test("an edit counts twice for the user's final text and against what it replaced; stored data holds no code", () => {
  const profile = learn(undefined, ...[1, 2].map(() => ({ kind: "edit" as const, language: "ts", text: single, before: double })));
  const quotes = resolveTastePreferences(profile).find((p) => p.id === "js:quotes");
  assert.equal(quotes?.weight, 4);
  const stored = JSON.stringify(profile);
  assert.doesNotMatch(stored, /const a|'x'|"x"/u, "only counts are stored");
  assert.equal(profile.signals, 2);
});

test("the profile is applied as instructions with the preferences that fired; paused applies nothing and learns nothing", () => {
  const profile = learn(undefined, ...[1, 2, 3].map(() => ({ kind: "accept" as const, language: "py", text: "def read_file(a):\n    return a\n\ndef write_file(b):\n    return b\n\ndef drop_all(c):\n    return c\n" })));
  const applied = composeTasteInstructions(profile);
  assert.match(applied.text ?? "", /snake_case/u);
  assert.deepEqual(applied.fired.map((p) => p.id).sort(), ["py:indent", "py:naming"]);
  const paused = { ...profile, paused: true };
  assert.deepEqual(composeTasteInstructions(paused), { text: null, fired: [] });
  assert.equal(learn(paused, { kind: "accept", language: "py", text: "x" }), paused, "paused: nothing is learned");
  const edited = { ...profile, overrides: { "py:naming": { text: "Use snake_case but keep acronyms upper-case." }, "py:indent": { disabled: true } } };
  const afterEdit = composeTasteInstructions(edited);
  assert.deepEqual(afterEdit.fired.map((p) => [p.id, p.source]), [["py:naming", "edited"]]);
  assert.equal(composeTasteInstructions(undefined).text, null, "reset (no profile): nothing is applied");
});

test("tool inputs and edited messages become signals", () => {
  assert.deepEqual(tasteOutputFromToolInput({ file_path: "src/a.ts", content: "x" }), { language: "ts", text: "x" });
  assert.deepEqual(tasteOutputFromToolInput({ file_path: "a.py", new_string: "y" }), { language: "py", text: "y" });
  assert.equal(tasteOutputFromToolInput({ command: "ls" }), null);
  const before = "Here:\n```ts\nconst a = \"x\";\n```\n";
  const after = "Here:\n```ts\nconst a = 'x';\n```\n";
  assert.deepEqual(tasteSignalsFromMessageEdit(before, after), [{ kind: "edit", language: "ts", text: "const a = 'x';\n", before: 'const a = "x";\n' }]);
  assert.deepEqual(tasteSignalsFromMessageEdit(before, before), []);
});

test("importing a profile is reviewed: untrusted files are refused, differences are listed, conflicts are never silent", () => {
  const mine = learn(undefined, ...[1, 2, 3].map(() => ({ kind: "accept" as const, language: "ts", text: single })));
  const theirs = learn(undefined, ...[1, 2, 3].flatMap(() => [{ kind: "accept" as const, language: "ts", text: double }, { kind: "accept" as const, language: "py", text: "def a_b(x):\n    return x\n\ndef c_d(x):\n    return x\n\ndef e_f(x):\n    return x\n" }]));
  const file = JSON.stringify({ ...exportTasteProfile({ ...theirs, userPreferences: [{ id: "user-tests", text: "Prefer table-driven tests." }] }, NOW) });
  assert.equal(parseTasteImport("not json").ok, false);
  assert.equal(parseTasteImport(JSON.stringify({ format: "orvlet-taste-profile", version: 1, extra: 1 })).ok, false);
  assert.equal(parseTasteImport(JSON.stringify({ ...JSON.parse(file), counters: { "js:quotes": { double: { for: -5, against: 0 } } } })).ok, false, "negative counts are refused");
  assert.equal(parseTasteImport("x".repeat(300_000)).ok, false);
  const parsed = parseTasteImport(file);
  assert.ok(parsed.ok);
  if (!parsed.ok) return;
  const changes = previewTasteImport(mine, parsed.profile);
  assert.deepEqual(changes.map((c) => [c.id, c.kind]).sort(), [["js:quotes", "conflict"], ["js:semicolons", "same"], ["py:indent", "new"], ["py:naming", "new"], ["user-tests", "new-own"]]);
  const untouched = applyTasteImport(mine, parsed.profile, {}, NOW);
  assert.deepEqual(resolveTastePreferences(untouched).map((p) => p.text), resolveTastePreferences(mine).map((p) => p.text), "no decision, no change");
  const merged = applyTasteImport(mine, parsed.profile, { "js:quotes": "mine", "py:naming": "theirs", "user-tests": "theirs", "py:indent": "skip" }, NOW);
  const texts = resolveTastePreferences(merged).map((p) => p.text);
  assert.ok(texts.some((t) => /single quotes/u.test(t)), "kept mine for the conflict");
  assert.ok(texts.some((t) => /snake_case/u.test(t)) && texts.some((t) => /table-driven/u.test(t)));
  assert.ok(!texts.some((t) => /four spaces|two spaces/u.test(t)), "skipped difference not applied");
  const takeTheirs = applyTasteImport(mine, parsed.profile, { "js:quotes": "theirs" }, NOW);
  assert.ok(resolveTastePreferences(takeTheirs).some((p) => /double quotes/u.test(p.text)));
});
