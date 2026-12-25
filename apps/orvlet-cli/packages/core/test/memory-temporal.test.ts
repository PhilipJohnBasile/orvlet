// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/memory-temporal.test.ts
// Time-aware memory (specs/memory-review-corrections.md, "Time awareness"): event dates parse
// strictly, labels follow the local date or the instant, a synthetic trip moves from upcoming to
// past in every derived view without anyone rewriting it, decay is unchanged, and consolidation
// never merges notes about different dates.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { NodeFileSystemAdapter } from "../../adapters/src/fs/index.ts";
import { formatAutoRecallReminder } from "../src/memory/auto-recall.ts";
import { planMemoryConsolidation } from "../src/memory/consolidation.ts";
import { annotateMemoryIndex, buildMemoryView, recalledBlockInput } from "../src/memory/memory-views.ts";
import { memoryStrength } from "../src/memory/ranking.ts";
import { formatRecalledMemoryBlock } from "../src/memory/recall-format.ts";
import { parseMemoryFile } from "../src/memory/record.ts";
import { FileMemoryStore } from "../src/memory/store.ts";
import { localDateKey, memoryEventStatus, parseMemoryEvent, parseMemoryEventValue } from "../src/memory/temporal.ts";
import { loadPinnedMemoryContent } from "../src/runtime/helpers/project-memory-context.ts";
import { buildProjectMemoryIndexView } from "../src/runtime/helpers/project-memory-index-view.ts";

const UTC = "UTC";
const at = (iso: string) => Date.parse(iso);

function tripFile(): string {
  return [
    "---",
    "name: tokyo-trip",
    "description: Trip to Tokyo for the design offsite",
    "metadata:",
    "  type: project",
    "  eventStart: 2026-11-02",
    "  eventEnd: 2026-11-09",
    "---",
    "",
    "The user is in Tokyo for the design offsite; meetings are in JST.",
    "",
  ].join("\n");
}

test("event bounds parse strictly; an end before the start is ignored", () => {
  assert.equal(parseMemoryEventValue("2026-11-02"), "2026-11-02");
  assert.equal(parseMemoryEventValue("2026-02-30"), undefined, "a date the calendar does not have");
  assert.equal(parseMemoryEventValue("next week"), undefined);
  assert.equal(parseMemoryEventValue("2026-11-02T09:30:00+09:00"), "2026-11-02T09:30:00+09:00");
  assert.equal(parseMemoryEventValue("2026-11-02T09:30"), undefined, "an instant needs Z or an offset");
  assert.equal(parseMemoryEventValue(new Date(Date.UTC(2026, 10, 2))), "2026-11-02");
  assert.deepEqual(parseMemoryEvent("2026-11-09", "2026-11-02"), { start: "2026-11-09" });
  assert.deepEqual(parseMemoryEvent("2026-11-02", "2026-11-09"), { start: "2026-11-02", end: "2026-11-09" });
  const record = parseMemoryFile("tokyo-trip", tripFile(), 1);
  assert.deepEqual(record.event, { start: "2026-11-02", end: "2026-11-09" });
});

test("labels for a range, a single day and instants, with whole calendar days", () => {
  const trip = { start: "2026-11-02", end: "2026-11-09" };
  assert.equal(memoryEventStatus(trip, at("2026-10-09T12:00:00Z"), UTC)?.label, "upcoming: starts 2026-11-02 (in 24 days), ends 2026-11-09");
  assert.equal(memoryEventStatus(trip, at("2026-11-01T12:00:00Z"), UTC)?.label, "upcoming: starts 2026-11-02 (tomorrow), ends 2026-11-09");
  assert.equal(memoryEventStatus(trip, at("2026-11-02T00:00:01Z"), UTC)?.label, "ongoing: until 2026-11-09 (ends in 7 days)");
  assert.equal(memoryEventStatus(trip, at("2026-11-09T23:59:00Z"), UTC)?.label, "ongoing: until 2026-11-09 (ends today)");
  assert.equal(memoryEventStatus(trip, at("2026-11-10T08:00:00Z"), UTC)?.label, "past: ended 2026-11-09 (yesterday)");
  assert.equal(memoryEventStatus(trip, at("2026-11-13T08:00:00Z"), UTC)?.label, "past: ended 2026-11-09 (4 days ago)");
  const day = { start: "2026-12-24" };
  assert.equal(memoryEventStatus(day, at("2026-12-24T10:00:00Z"), UTC)?.label, "ongoing: 2026-12-24 (today)");
  assert.equal(memoryEventStatus(day, at("2026-12-20T10:00:00Z"), UTC)?.label, "upcoming: on 2026-12-24 (in 4 days)");
  assert.equal(memoryEventStatus(day, at("2026-12-27T10:00:00Z"), UTC)?.label, "past: was on 2026-12-24 (3 days ago)");
  const launch = { start: "2026-11-02T15:00:00Z" };
  assert.equal(memoryEventStatus(launch, at("2026-11-02T14:00:00Z"), UTC)?.state, "upcoming");
  assert.equal(memoryEventStatus(launch, at("2026-11-02T14:00:00Z"), UTC)?.label, "upcoming: on 2026-11-02T15:00:00Z (later today)");
  assert.equal(memoryEventStatus(launch, at("2026-11-02T16:00:00Z"), UTC)?.label, "past: was on 2026-11-02T15:00:00Z (earlier today)");
  assert.equal(memoryEventStatus(undefined, Date.now()), undefined);
});

test("a calendar date follows the local date of the zone; an instant is the same moment everywhere", () => {
  const trip = { start: "2026-11-02", end: "2026-11-09" };
  const moment = at("2026-11-09T20:00:00Z");
  // 20:00 UTC on the 9th is already the 10th in Kiritimati (UTC+14) but still the 9th in Pago Pago.
  assert.equal(localDateKey(moment, "Pacific/Kiritimati"), "2026-11-10");
  assert.equal(localDateKey(moment, "Pacific/Pago_Pago"), "2026-11-09");
  assert.equal(memoryEventStatus(trip, moment, "Pacific/Kiritimati")?.state, "past");
  assert.equal(memoryEventStatus(trip, moment, "Pacific/Pago_Pago")?.state, "ongoing");
  const call = { start: "2026-11-09T19:00:00Z" };
  assert.equal(memoryEventStatus(call, moment, "Pacific/Kiritimati")?.state, "past");
  assert.equal(memoryEventStatus(call, moment, "Pacific/Pago_Pago")?.state, "past");
});

async function withFolder(run: (root: string, store: FileMemoryStore, clock: { now: number }) => Promise<void>) {
  const base = await mkdtemp(join(tmpdir(), "orvlet-memory-temporal-"));
  const root = join(base, "memory");
  await mkdir(root, { recursive: true });
  const clock = { now: at("2026-10-09T12:00:00Z") };
  try {
    await run(root, new FileMemoryStore({ fileSystem: new NodeFileSystemAdapter(), rootDir: root, now: () => clock.now }), clock);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}

test("a synthetic trip moves from upcoming to past in the index, recall, pinned and automatic recall views", async () => {
  await withFolder(async (root, store, clock) => {
    await store.retain({
      name: "tokyo-trip",
      description: "Trip to Tokyo for the design offsite",
      content: "The user is in Tokyo for the design offsite; meetings are in JST.",
      type: "project",
      layer: "pinned",
      pinApprovedByUser: true,
      event: { start: "2026-11-02", end: "2026-11-09" },
    });
    await store.retain({ name: "deploy-order", description: "Deploy order", content: "Staging first." });
    const file = await readFile(join(root, "tokyo-trip.md"), "utf8");
    assert.match(file, /eventStart: 2026-11-02/u);
    assert.match(file, /eventEnd: 2026-11-09/u);
    const index = await readFile(join(root, "MEMORY.md"), "utf8");
    const fileSystem = new NodeFileSystemAdapter();

    const before = await buildProjectMemoryIndexView(fileSystem, root, index, clock.now, UTC);
    assert.match(before, /^Today is 2026-10-09 \(local date\)\./u);
    assert.match(before, /\(tokyo-trip\.md\) — Trip to Tokyo for the design offsite \[upcoming: starts 2026-11-02 \(in 24 days\), ends 2026-11-09\]/u);
    assert.match(before, /\(deploy-order\.md\) — Deploy order$/mu, "an undated line is unchanged");

    clock.now = at("2026-11-13T09:00:00Z");
    const after = await buildProjectMemoryIndexView(fileSystem, root, index, clock.now, UTC);
    assert.match(after, /^Today is 2026-11-13 \(local date\)\./u);
    assert.match(after, /\[past: ended 2026-11-09 \(4 days ago\)\]/u);
    assert.equal(await readFile(join(root, "tokyo-trip.md"), "utf8"), file, "the memory file itself was not rewritten");

    const record = (await store.get("tokyo-trip"))!;
    const view = buildMemoryView([record], []);
    const block = formatRecalledMemoryBlock(recalledBlockInput(record, view, { nowMs: clock.now, timeZone: UTC }));
    assert.match(block, /when="past" event="2026-11-02\/2026-11-09"/u);
    assert.match(block, /\nTime: past: ended 2026-11-09 \(4 days ago\)\.\n/u);

    const pinned = await loadPinnedMemoryContent({ fileSystemPort: fileSystem }, root, { nowMs: clock.now, timeZone: UTC });
    assert.match(pinned ?? "", /name="tokyo-trip"[^>]*when="past"/u);
    assert.match(pinned ?? "", /Time: past: ended 2026-11-09/u);

    const reminder = formatAutoRecallReminder({
      ranked: [{ record, score: 1, lexical: 1, strength: 1 }],
      mode: "keywords",
      pending: 0,
      view,
      nowMs: clock.now,
    });
    assert.match(reminder?.body ?? "", /when="past"/u);
  });
});

test("decay is not revision: a past event keeps its strength, salience and layer, and is never archived for being past", async () => {
  const now = at("2027-03-01T00:00:00Z");
  const content = (dated: boolean) =>
    [
      "---",
      "name: trip",
      "description: Trip",
      "metadata:",
      "  type: project",
      ...(dated ? ["  eventStart: 2026-11-02", "  eventEnd: 2026-11-09"] : []),
      "---",
      "",
      "Trip notes.",
    ].join("\n");
  const dated = parseMemoryFile("trip", content(true), at("2026-10-01T00:00:00Z"));
  const undated = parseMemoryFile("trip", content(false), at("2026-10-01T00:00:00Z"));
  assert.equal(memoryStrength(dated, undefined, now), memoryStrength(undated, undefined, now));
  assert.equal(dated.salience, undated.salience);
  assert.equal(dated.layer, "semantic");
  const plan = planMemoryConsolidation({ records: [dated], usage: {}, nowMs: now });
  assert.deepEqual(plan.decayed, [], "a past semantic event is not archived");
});

test("consolidation never merges two notes about different dates", () => {
  const note = (name: string, start: string, end: string) =>
    parseMemoryFile(
      name,
      ["---", `name: ${name}`, "description: Team offsite trip", "metadata:", "  type: project", `  eventStart: ${start}`, `  eventEnd: ${end}`, "---", "", "Offsite trip with the design team in Tokyo, hotel near Shibuya."].join("\n"),
      1,
    );
  const spring = note("offsite-spring", "2026-04-01", "2026-04-05");
  const autumn = note("offsite-autumn", "2026-11-02", "2026-11-09");
  assert.deepEqual(planMemoryConsolidation({ records: [spring, autumn], usage: {}, nowMs: 2 }).merges, []);
  const autumnCopy = note("offsite-autumn-copy", "2026-11-02", "2026-11-09");
  assert.equal(planMemoryConsolidation({ records: [autumn, autumnCopy], usage: {}, nowMs: 2 }).merges.length, 1);
});

test("an index line hand-written for a dated memory is labelled; frontmatter in MEMORY.md stays first", async () => {
  await withFolder(async (root) => {
    await writeFile(join(root, "tokyo-trip.md"), tripFile());
    const record = parseMemoryFile("tokyo-trip", tripFile(), 1);
    const content = "---\ntitle: notes\n---\n# Notes\n- [Trip](./tokyo-trip.md) — Tokyo\n";
    const annotated = annotateMemoryIndex(content, buildMemoryView([record], []), { nowMs: at("2026-11-05T10:00:00Z"), timeZone: UTC });
    assert.ok(annotated.startsWith("---\ntitle: notes\n---\nToday is 2026-11-05 (local date).\n# Notes\n"));
    assert.match(annotated, /\(\.\/tokyo-trip\.md\) — Tokyo \[ongoing: until 2026-11-09 \(ends in 4 days\)\]/u);
  });
});
