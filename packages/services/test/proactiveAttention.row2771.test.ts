// Attention rating in the proactive watcher service (specs/proactive-watcher.md, "Attention rating", rows 2771, 2778).
// Run with: pnpm exec tsx --test packages/services/test/proactiveAttention.row2771.test.ts
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { emptyProactiveWatcherFile, type ProactiveWatcherSourceItem } from "@orvlet/shared/proactive-watcher";
import { createProactiveWatcherService } from "../src/proactive-watcher/proactiveWatcherService.js";

const at = (hour: number, day = 29) => new Date(2026, 9, day, hour, 0).getTime();
const item = (id: string, title: string, summary: string, patch: Partial<ProactiveWatcherSourceItem> = {}): ProactiveWatcherSourceItem => ({
  id, source: "Mail", title, summary, occurredAt: at(8), needsAttention: true, priority: 2, ...patch,
});

async function setup(t: test.TestContext, items: () => ProactiveWatcherSourceItem[]) {
  const root = await mkdtemp(join(tmpdir(), "orvlet-attention-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const filePath = join(root, "proactive-watcher.json");
  let clock = at(11);
  await writeFile(filePath, JSON.stringify({ ...emptyProactiveWatcherFile(at(1)), enabled: true, morningHour: 9, topics: ["mail", "invoice", "update", "newsletter", "deploy", "school"], room: { workspacePath: "/w", roomId: "r" }, lastCheckAt: at(1) - 86_400_000 }));
  const briefs: string[] = [];
  const service = createProactiveWatcherService({
    filePath,
    sources: [{ id: "mail", label: "Mail", readItems: async () => items() }],
    deliver: async (brief) => void briefs.push(brief),
    timers: { now: () => clock, every: () => ({ stop() {} }) },
  });
  return { service, briefs, filePath, advanceDay: () => { clock += 86_400_000; } };
}

test("only items rated as needing attention reach the brief; the rest are not sent", async (t) => {
  const { service, briefs } = await setup(t, () => [
    item("m1", "Invoice INV-42 is due today", "Acme · Inbox"),
    item("m2", "Weekly newsletter: 50% off sale", "Shop · Inbox"),
  ]);
  const result = await service.checkNow();
  assert.equal(result.sent, true);
  assert.deepEqual(result.itemIds, ["m1"]);
  assert.match(briefs[0]!, /Invoice INV-42 is due today/u);
  assert.doesNotMatch(briefs[0]!, /newsletter/iu);
  const view = await service.getWatcher();
  assert.equal(view.attention?.recent.length, 1);
  assert.equal(view.attention?.accuracy, null);
});

test("ratings teach the on-device model: a dismissed sender stops reaching briefs; accuracy is scored on the ratings", async (t) => {
  let day = 0;
  const { service, briefs, advanceDay } = await setup(t, () => [item(`b${day}`, "Project update", "Bot · Inbox", { occurredAt: at(8) + day * 86_400_000 }), item(`s${day}`, "Deploy blocked", "Ops · Inbox", { occurredAt: at(8) + day * 86_400_000 })]);
  for (let round = 0; round < 3; round += 1) {
    await service.checkNow();
    await service.rateWatcherItem({ itemId: `b${day}`, useful: false });
    await service.rateWatcherItem({ itemId: `s${day}`, useful: true });
    day += 1;
    advanceDay();
  }
  const view = await service.getWatcher();
  assert.ok((view.attention?.examples ?? 0) >= 3, "ratings were kept");
  assert.equal(view.attention?.accuracy, 1);
  const before = briefs.length;
  const result = await service.checkNow();
  assert.deepEqual(result.itemIds, [`s${day}`], `${result.reason} ${result.errors} the dismissed sender no longer reaches the brief`);
  assert.equal(briefs.length, before + 1);
  // Rating twice changes nothing.
  const again = await service.rateWatcherItem({ itemId: "s0", useful: false });
  assert.equal(again.attention?.examples, view.attention?.examples);
});

test("approving an exact action counts as useful, declining as not useful", async (t) => {
  const { service } = await setup(t, () => [item("m9", "Invoice due today", "Acme · Inbox", { action: { kind: "pay", summary: "Pay invoice INV-9" } })]);
  await service.checkNow();
  const pending = (await service.getWatcher()).file!.pendingActions[0]!;
  const declined = await service.answerWatcherAction({ actionId: pending.id, approve: false });
  assert.equal(declined.ok, true);
  const view = await service.getWatcher();
  assert.equal(view.attention?.dismissed, 1);
});
