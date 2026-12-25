import assert from "node:assert/strict";
import test from "node:test";
import { needlePrompt, sizeNeedlePrompt } from "../packages/desktop/native/orvlet-engine/bench/needle-prompt.mjs";
const code = "1234-ABCD";
test("needle placement and text stay fixed while tokenizer sizing converges", async () => {
  let calls = 0;
  const result = await sizeNeedlePrompt({ targetTokens: 400000, depth: 0.9, code, count: async prompt => {
    calls++; const lines = prompt.split("\n").filter(line => line.startsWith("Log ")).length;
    assert.equal(prompt.split(code).length, 2);
    const before = prompt.slice(0, prompt.indexOf("IMPORTANT RECORD")).split("\n").filter(line => line.startsWith("Log ")).length;
    assert.equal(before, Math.floor(lines * 0.9)); return 40 + lines * 20;
  } });
  assert.equal(result.promptTokens, 400000); assert.equal(result.lines, 19998);
  assert.equal(result.calls, calls); assert.ok(calls <= 24);
});
test("invalid counts and exhausted sizing fail without a usable prompt", async () => {
  for (const value of [NaN, -1, 1.5, Infinity]) {
    await assert.rejects(sizeNeedlePrompt({ targetTokens: 400000, depth: 0.9, code, count: async () => value }), /Invalid tokenizer count/u);
  }
  await assert.rejects(sizeNeedlePrompt({ targetTokens: 400000, depth: 0.9, code, maximumCalls: 1, count: async () => 10 }), /call budget/u);
  assert.throws(() => needlePrompt(10, 1, code));
});
