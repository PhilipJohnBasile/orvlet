// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import assert from "node:assert/strict";

const words = ["harbour", "crate", "lantern", "tide", "ledger", "mast", "cargo", "fog", "anchor", "barrel", "gull", "pier", "rope", "sail", "dock", "quay"];
const maximumLines = 65536;
export function needlePrompt(total, depth, code) {
  assert.ok(Number.isSafeInteger(total) && total > 0 && total <= maximumLines);
  assert.ok(Number.isFinite(depth) && depth >= 0 && depth < 1);
  assert.match(code, /^\d{4}-[A-F0-9]{4}$/u);
  const lines = [], at = Math.floor(total * depth);
  for (let n = 0; n < total; n++) {
    if (n === at) lines.push(`IMPORTANT RECORD: the vault code of the old lighthouse is ${code}. Remember it.`);
    const a = words[n % 16], b = words[(n * 7 + 3) % 16], c = words[(n * 11 + 5) % 16];
    lines.push(`Log ${n}: the ${a} by the ${b} was moved near the ${c} at hour ${n % 24}.`);
  }
  return `${lines.join("\n")}\n\nQuestion: what is the vault code of the old lighthouse? Answer with the code only.`;
}

/** Counts complete model-rendered prompts; performs no inference and never changes needle depth. */
export async function sizeNeedlePrompt({ targetTokens, depth, code, count, maximumCalls = 24 }) {
  assert.ok(Number.isSafeInteger(targetTokens) && targetTokens >= 512 && targetTokens <= 1_048_576);
  assert.ok(Number.isSafeInteger(maximumCalls) && maximumCalls > 0 && maximumCalls <= 24);
  const measured = new Map(); let calls = 0;
  const measure = async lines => {
    if (measured.has(lines)) return measured.get(lines);
    assert.ok(calls++ < maximumCalls, "Tokenizer sizing exceeded its call budget");
    const value = await count(needlePrompt(lines, depth, code));
    assert.ok(Number.isSafeInteger(value) && value > 0, "Invalid tokenizer count");
    measured.set(lines, value); return value;
  };
  let low = 1, high = Math.min(maximumLines, Math.max(1, Math.ceil(targetTokens * 4 / 70)));
  while (await measure(high) < targetTokens) {
    assert.ok(high < maximumLines, "Could not bracket the target prompt size");
    low = high + 1; high = Math.min(maximumLines, high * 2);
  }
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (await measure(middle) >= targetTokens) high = middle;
    else low = middle + 1;
  }
  const promptTokens = await measure(low);
  assert.ok(promptTokens >= targetTokens && promptTokens <= targetTokens + 64, "Tokenizer-sized prompt exceeds target tolerance");
  return { prompt: needlePrompt(low, depth, code), promptTokens, lines: low, calls };
}
