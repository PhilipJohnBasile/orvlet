import assert from "node:assert/strict";
import test from "node:test";
import { CompactTrigger } from "@orvlet/contracts";
import {
  getAutoCompactThreshold,
  getCompactKeptTailBudget,
  shouldAutoCompact,
  type CompactModelMessage,
} from "../src/compact/index.js";
import { selectCompactEntries, estimateRuntimeEntryTokens } from "../src/runtime/helpers/compact-selection.js";

const config = { contextWindow: 12_000, maxOutputTokens: 4_000 };
const big = (n: number) => "x".repeat(n * 4);

function entries(sizes: number[]) {
  return sizes.flatMap((n, i) => [
    { message: { role: "user" as const, content: `q${i}` } },
    { message: { role: "assistant" as const, content: big(n) } },
  ]);
}

test("kept tail fits under the trigger on a small window", () => {
  const threshold = getAutoCompactThreshold(config);
  const budget = getCompactKeptTailBudget(threshold);
  const all = entries([500, 500, 3_000, 3_000]);
  const untrimmed = selectCompactEntries({ entries: all, trigger: CompactTrigger.Auto, minimumGroupsToPreserve: 2 });
  assert.ok(estimateRuntimeEntryTokens(untrimmed.preservedEntries) > budget);
  const sel = selectCompactEntries({
    entries: all, trigger: CompactTrigger.Auto, minimumGroupsToPreserve: 2, keptTokenBudget: budget,
  });
  assert.ok(estimateRuntimeEntryTokens(sel.preservedEntries) <= budget);
  assert.ok(sel.groupsPreserved < 2);
  const oversized = selectCompactEntries({
    entries: entries([500, 500, 9_000]), trigger: CompactTrigger.Auto, keptTokenBudget: budget,
  });
  assert.equal(oversized.groupsPreserved, 0);
});

test("no second compaction without growth past the trigger", () => {
  const threshold = getAutoCompactThreshold(config);
  const messages: CompactModelMessage[] = entries([500, 500, 500]).map((e) => e.message);
  const post = threshold + 10; // worst case: the result still sits above the trigger
  const messagesNow: CompactModelMessage[] = [...messages, { role: "user", content: big(post) }];
  assert.equal(shouldAutoCompact({ messages: messagesNow, config }).shouldCompact, true);
  const repeat = shouldAutoCompact({ messages: messagesNow, config, lastCompactPostTokens: estimateTokens(messagesNow) });
  assert.equal(repeat.shouldCompact, false);
  assert.equal(repeat.reason, "recently_compacted");
  const grown = [...messagesNow, { role: "assistant", content: big(threshold) }];
  assert.equal(
    shouldAutoCompact({ messages: grown, config, lastCompactPostTokens: estimateTokens(messagesNow) }).shouldCompact,
    true,
  );
});

function estimateTokens(m: CompactModelMessage[]): number {
  return shouldAutoCompact({ messages: m, config }).estimatedTokenCount;
}
