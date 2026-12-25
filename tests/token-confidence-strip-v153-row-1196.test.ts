// Focused stream-metric tests for row 1196; the existing loop-monitor tests cover retry semantics.
import assert from "node:assert/strict";
import test from "node:test";
import { createLoopMonitorWatch, describeLoopDetection, type LoopMonitorDetection } from "../packages/shared/src/loop-monitor.ts";
import { readChoiceLogprobTokens } from "../apps/orvlet-cli/packages/adapters/src/model/token-confidence.ts";
import { applyConversationDeltas } from "../packages/shared/src/orvlet-protocol-v4/apply.ts";
import { coalesceConversationDeltas } from "../packages/shared/src/orvlet-protocol-v4/coalesce.ts";
import { conversationDeltaSchema, type ConversationDelta } from "../packages/shared/src/orvlet-protocol-v4/delta.ts";
import type { ConversationSnapshot } from "../packages/shared/src/orvlet-protocol-v4/snapshot.ts";

test("adapter carries optional normalized entropy aligned with each valid token logprob", () => {
  assert.deepEqual(
    readChoiceLogprobTokens({
      choices: [{ logprobs: { content: [
        { token: "a", logprob: Math.log(0.5), entropy: 0.25 },
        { token: "b", logprob: Math.log(0.25), entropy: 2 },
        { token: "ignored", logprob: Number.NaN, entropy: 0.5 },
      ] } }],
    }),
    { logprobs: [Math.log(0.5), Math.log(0.25)], entropy: [0.25, undefined], text: "ab" },
  );
});

test("rolling confidence, normalized entropy, and perplexity use only aligned valid token metrics", () => {
  const watch = createLoopMonitorWatch({ threshold: 0.5 });
  watch.pushTokens({
    logprobs: [Math.log(0.5), Math.log(0.25), Number.NaN],
    entropy: [0.2, 0.8, 0.4],
    text: "ab",
  });

  const metrics = watch.metrics();
  assert.equal(metrics?.tokens, 2);
  assert.ok(Math.abs((metrics?.confidence ?? 0) - Math.sqrt(0.5 * 0.25)) < 1e-12);
  assert.ok(Math.abs((metrics?.perplexity ?? 0) - 1 / Math.sqrt(0.5 * 0.25)) < 1e-12);
  assert.ok(Math.abs((metrics?.entropy ?? 0) - 0.5) < 1e-12);
});

test("rolling diagnostics are capped at 64 records and omitted without a valid signal", () => {
  const empty = createLoopMonitorWatch({ threshold: 0.5 });
  assert.equal(empty.metrics(), undefined);

  const watch = createLoopMonitorWatch({ threshold: 0.5 });
  watch.pushTokens({ logprobs: [0, ...Array.from({ length: 64 }, () => Math.log(0.5))], entropy: [], text: "x" });
  const metrics = watch.metrics();
  assert.equal(metrics?.tokens, 64);
  assert.ok(Math.abs((metrics?.confidence ?? 0) - 0.5) < 1e-12);
  assert.ok(Math.abs((metrics?.perplexity ?? 0) - 2) < 1e-12);
  assert.equal(metrics?.entropy, undefined);
});

test("a flag-worthy repeating step keeps updating its numeric strip while the answer continues", () => {
  const watch = createLoopMonitorWatch({ threshold: 0.5 });
  for (let index = 0; index < 80; index += 1) {
    watch.pushTokens({ logprobs: [Math.log(0.2)], entropy: [0.1], text: "the same line again. " });
  }
  assert.ok(watch.detected());
  const before = watch.metrics();
  watch.pushTokens({ logprobs: [Math.log(0.8)], entropy: [0.9], text: "and the answer continues. " });
  const after = watch.metrics();
  assert.equal(after?.tokens, before?.tokens);
  assert.notEqual(after?.confidence, before?.confidence);
  assert.notEqual(after?.entropy, before?.entropy);
});

test("repetition with low normalized entropy is detected even when chosen-token confidence is high", () => {
  const watch = createLoopMonitorWatch({ threshold: 0.5 });
  let detection: LoopMonitorDetection | undefined;
  for (let index = 0; index < 24; index += 1) {
    detection ??= watch.pushTokens({
      logprobs: [Math.log(0.9)],
      entropy: [0.1],
      text: "the same line again. ",
    });
  }

  assert.ok(detection);
  assert.equal(detection.reason, "low-entropy");
  assert.ok(Math.abs((detection?.confidence ?? 0) - 0.9) < 1e-12);
  assert.ok(Math.abs((detection?.entropy ?? 0) - 0.1) < 1e-12);
  assert.equal(detection?.threshold, 0.2);
  assert.ok((detection?.entropyTokens ?? 0) >= 8);
  assert.equal(
    describeLoopDetection(detection, { model: "fixture-model", action: "flag" }),
    "Possible loop in fixture-model: the text repeats and normalized token entropy is 0.10 (below 0.20) over the last 8 entropy-scored tokens.",
  );
});

test("low normalized entropy without repeated text is not detected", () => {
  const watch = createLoopMonitorWatch({ threshold: 0.5 });
  for (let index = 0; index < 24; index += 1) {
    watch.pushTokens({ logprobs: [Math.log(0.9)], entropy: [0.1], text: `word_${index} ` });
  }
  assert.equal(watch.detected(), undefined);
});

test("confident repeated text with entropy at the cutoff or missing/invalid entropy is not detected", () => {
  const atCutoff = createLoopMonitorWatch({ threshold: 0.5 });
  const missing = createLoopMonitorWatch({ threshold: 0.5 });
  const invalid = createLoopMonitorWatch({ threshold: 0.5 });
  for (let index = 0; index < 24; index += 1) {
    const text = "the same line again. ";
    atCutoff.pushTokens({ logprobs: [Math.log(0.9)], entropy: [0.2], text });
    missing.pushTokens({ logprobs: [Math.log(0.9)], text });
    invalid.pushTokens({ logprobs: [Math.log(0.9)], entropy: [Number.NaN], text });
  }

  assert.equal(atCutoff.detected(), undefined, "the entropy cutoff is strict");
  assert.equal(missing.detected(), undefined, "missing entropy cannot trigger it");
  assert.equal(invalid.detected(), undefined, "non-finite entropy is ignored");
  assert.equal(missing.metrics()?.entropy, undefined);
  assert.equal(invalid.metrics()?.entropy, undefined);
});

test("low-entropy detection requires eight values and uses only the bounded 64-token window", () => {
  const tooFew = createLoopMonitorWatch({ threshold: 0.5 });
  for (let index = 0; index < 7; index += 1) {
    tooFew.pushTokens({ logprobs: [Math.log(0.9)], entropy: [0.1], text: "the same line again. " });
  }
  assert.equal(tooFew.detected(), undefined, "fewer than eight entropy values cannot trigger it");
  assert.equal(
    tooFew.pushTokens({ logprobs: [Math.log(0.9)], entropy: [0.1], text: "the same line again. " })?.reason,
    "low-entropy",
    "the eighth entropy-scored token can trigger a repeated stream",
  );

  const windowed = createLoopMonitorWatch({ threshold: 0.5 });
  for (let index = 0; index < 8; index += 1) {
    windowed.pushTokens({ logprobs: [Math.log(0.9)], entropy: [0.1], text: `alpha${index} ` });
  }
  for (let index = 0; index < 64; index += 1) {
    windowed.pushTokens({ logprobs: [Math.log(0.9)], entropy: [0.9], text: `beta${index} ` });
  }
  assert.equal(windowed.metrics()?.tokens, 64);
  assert.ok(Math.abs((windowed.metrics()?.entropy ?? 0) - 0.9) < 1e-12);
  for (let index = 0; index < 24; index += 1) {
    windowed.pushTokens({ logprobs: [Math.log(0.9)], entropy: [0.9], text: "the same line again. " });
  }
  assert.equal(windowed.detected(), undefined, "expired low entropy cannot trigger on later confident repetition");
});

test("coalesced transcript deltas retain the latest metrics and the reducer updates only the assistant row", () => {
  const row = {
    rowId: 1,
    turnId: "turn-1",
    createdAt: new Date().toISOString(),
    createdAtSeq: 1,
    kind: "assistantText",
    text: "",
    state: "streaming",
  } as const;
  const first = { tokens: 8, confidence: 0.5, entropy: 0.8, perplexity: 2 };
  const latest = { tokens: 16, confidence: 0.75, entropy: 0.4, perplexity: 1.33 };
  const deltas = [
    conversationDeltaSchema.parse({ op: "row.delta", rowId: 1, path: "text", append: "hello ", tokenMetrics: first }),
    conversationDeltaSchema.parse({ op: "row.delta", rowId: 1, path: "text", append: "world", tokenMetrics: latest }),
  ] as ConversationDelta[];
  const coalesced = coalesceConversationDeltas(deltas);
  assert.equal(coalesced.length, 1);
  assert.equal(coalesced[0]?.op, "row.delta");
  if (coalesced[0]?.op !== "row.delta") return;
  assert.deepEqual(coalesced[0].tokenMetrics, latest);

  const snapshot = {
    rows: { window: [row], totalCount: 1, firstRowId: 1 },
  } as unknown as ConversationSnapshot;
  const applied = applyConversationDeltas(snapshot, coalesced);
  const updated = applied.rows.window[0] as typeof row & { tokenMetrics?: typeof latest };
  assert.equal(updated.text, "hello world");
  assert.deepEqual(updated.tokenMetrics, latest);
});
