// Run: pnpm exec tsx --test packages/shared/test/proactiveAttention.row2771.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { attentionPriority, emptyAttentionModel, learnAttention, rateAttention, scoreAttention, untracedBriefNumbers } from "../src/proactiveAttention.ts";
import type { ProactiveWatcherSourceItem } from "../src/proactive-watcher.ts";

const item = (id: string, title: string, summary: string, priority = 2): ProactiveWatcherSourceItem => ({ id, source: "Mail", title, summary, occurredAt: 1, needsAttention: true, priority });

test("cues: urgent mail needs attention, newsletters do not", () => {
  const model = emptyAttentionModel();
  assert.equal(rateAttention(item("1", "Invoice INV-42 is due today", "Acme · Inbox"), model).needsAttention, true);
  assert.equal(rateAttention(item("2", "Weekly newsletter: 50% off sale", "shop · Inbox"), model).needsAttention, false);
  assert.ok(rateAttention(item("1", "Invoice due today", "Acme · Inbox"), model).reasons.includes("urgent wording"));
});

test("learning: dismissing a sender lowers its score, accepting raises it, and the score reflects the ratings", () => {
  let model = emptyAttentionModel();
  const noisy = item("3", "Project update", "Bot · Inbox");
  const before = rateAttention(noisy, model).score;
  for (let index = 0; index < 4; index += 1) model = learnAttention(model, noisy, false, index);
  assert.ok(rateAttention(noisy, model).score < before - 0.2, "dismissed sender drops");
  assert.equal(rateAttention(noisy, model).needsAttention, false);
  const wanted = item("4", "Question about the school form", "Sam · Inbox", 1);
  for (let index = 0; index < 4; index += 1) model = learnAttention(model, wanted, true, 10 + index);
  assert.equal(rateAttention(wanted, model).needsAttention, true);
  const score = scoreAttention(model);
  assert.equal(score.examples, 8);
  assert.equal(score.useful, 4);
  assert.equal(score.accuracy, 1);
  assert.equal(scoreAttention(emptyAttentionModel()).accuracy, null);
});

test("priority bands and bounded weights", () => {
  assert.deepEqual([0.4, 0.5, 0.7, 0.9].map(attentionPriority), [0, 1, 2, 3]);
  let model = emptyAttentionModel();
  const subject = item("5", "Deploy blocked", "Ops · Inbox");
  for (let index = 0; index < 200; index += 1) model = learnAttention(model, subject, true, index);
  assert.ok(Object.values(model.weights).every((weight) => Math.abs(weight) <= 4));
  assert.equal(model.examples.length, 200);
});

test("numbers in a brief must trace to a recorded result", () => {
  const items = [item("1", "Invoice INV-42 is due", "Acme · Inbox"), item("2", "Release candidate failed", "CI · Inbox")];
  const brief = ["Morning brief — Sat, Oct 31, 2026", "", "2 items need attention:", "1. [Mail] Invoice INV-42 is due — Acme · Inbox", "2. [Mail] Release candidate failed — CI · Inbox", "", "Nothing has been sent, paid, signed or deleted. Approve an action in Settings → Bot to run it."].join("\n");
  assert.deepEqual(untracedBriefNumbers(brief, items, 2), []);
  assert.deepEqual(untracedBriefNumbers(`${brief}\nRevenue is up 37%.`, items, 2), ["37"]);
});
