// specs/ui-redesign.md "P1-4". Run: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/starterPrompts.rowP14.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { STARTER_PROMPTS, TIPS_STORAGE_KEY, claimTip, readShownTips } from "../src/v4/composer/starterPrompts.js";

function memoryStorage() {
  const values = new Map<string, string>();
  return { getItem: (k: string) => values.get(k) ?? null, setItem: (k: string, v: string) => void values.set(k, v) };
}

test("three starter prompts", () => {
  assert.equal(STARTER_PROMPTS.length, 3);
  assert.equal(new Set(STARTER_PROMPTS).size, 3);
});

test("a tip is claimed once and never returns", () => {
  const storage = memoryStorage();
  assert.equal(claimTip("slash", storage), true);
  assert.equal(claimTip("slash", storage), false);
  assert.equal(claimTip("mention", storage), true);
  assert.deepEqual([...readShownTips(storage)].sort(), ["mention", "slash"]);
});

test("corrupt or blocked storage reads as nothing shown", () => {
  const storage = memoryStorage();
  storage.setItem(TIPS_STORAGE_KEY, "{not json");
  assert.equal(readShownTips(storage).size, 0);
  assert.equal(claimTip("tool", { getItem: () => null, setItem: () => { throw new Error("blocked"); } }), true);
});
