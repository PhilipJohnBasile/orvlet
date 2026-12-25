// Opt-in activity timeline (specs/browser-pane-refresh-2026-10.md, row 1829).
// Run: pnpm exec tsx --test tests/activity-timeline-row1829.test.ts
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  ACTIVITY_MERGE_GAP_MS,
  DEFAULT_ACTIVITY_POLICY,
  activityMemories,
  deleteActivity,
  normalizeActivityPolicy,
  parseActivityDeleteScope,
  pruneActivity,
  recordActivity,
  searchActivity,
  searchActivityMemories,
  type ActivityEvent,
  type ActivityPolicy,
} from "../packages/shared/src/activity-timeline.ts";
import { createActivityTimelineService } from "../packages/desktop/src/main/activityTimeline/activityTimelineService.ts";
import { createActivityTimelineSampler } from "../packages/desktop/src/main/activityTimeline/activityTimelineSampler.ts";

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
let counter = 0;
const id = () => `e${++counter}`;
const on = (patch: Partial<ActivityPolicy> = {}): ActivityPolicy => normalizeActivityPolicy({ enabled: true, includedApps: ["Xcode"], includedSites: ["docs.example.com"], ...patch });

test("nothing is recorded until the user turns it on, includes the app or site, and does not pause", () => {
  const app = { kind: "app-focus" as const, name: "Xcode", windowTitle: "App.swift", at: 1000 };
  const site = { kind: "site-visit" as const, url: "https://docs.example.com/guide?token=abc#x", title: "Guide", at: 1000 };
  assert.deepEqual(recordActivity([], DEFAULT_ACTIVITY_POLICY, app, id), [], "off by default");
  assert.deepEqual(recordActivity([], on({ paused: true }), app, id), [], "paused");
  assert.deepEqual(recordActivity([], on({ includedApps: [] }), app, id), [], "an app that is not included");
  assert.deepEqual(recordActivity([], on({ includedSites: [] }), site, id), [], "a site that is not included");
  assert.equal(recordActivity([], on(), { ...app, name: "Mail" }, id).length, 0);
  assert.equal(recordActivity([], on(), { ...site, url: "https://other.example/x" }, id).length, 0);
  assert.equal(recordActivity([], on(), { ...site, url: "chrome://settings" }, id).length, 0);
  const events = recordActivity(recordActivity([], on(), app, id), on(), site, id);
  assert.equal(events.length, 2);
  const visit = events.find((event) => event.kind === "site-visit")!;
  assert.equal(visit.url, "https://docs.example.com/guide", "the query and fragment are dropped");
  assert.equal(visit.source, "docs.example.com");
  assert.equal(JSON.stringify(events).includes("token"), false);
});

test("sites include their subdomains, apps match by name or bundle id, and consecutive stretches merge", () => {
  const policy = on({ includedApps: ["com.apple.dt.Xcode", "Notes.app"], includedSites: ["https://www.Example.com/path"] });
  assert.deepEqual(policy.includedSites, ["example.com"]);
  assert.equal(recordActivity([], policy, { kind: "site-visit", url: "https://blog.example.com/a", at: 1 }, id).length, 1);
  assert.equal(recordActivity([], policy, { kind: "site-visit", url: "https://notexample.com/a", at: 1 }, id).length, 0);
  assert.equal(recordActivity([], policy, { kind: "app-focus", name: "Xcode", bundleId: "com.apple.dt.Xcode", at: 1 }, id).length, 1);
  assert.equal(recordActivity([], policy, { kind: "app-focus", name: "Notes", at: 1 }, id).length, 1);

  let events: ActivityEvent[] = [];
  events = recordActivity(events, policy, { kind: "app-focus", name: "Notes", windowTitle: "Todo", at: 0 }, id);
  events = recordActivity(events, policy, { kind: "app-focus", name: "Notes", windowTitle: "Todo", at: 5000 }, id);
  events = recordActivity(events, policy, { kind: "app-focus", name: "Notes", windowTitle: "Ideas", at: 10_000 }, id);
  assert.equal(events.length, 1, "one stretch");
  assert.deepEqual([events[0]!.at, events[0]!.until, events[0]!.title], [0, 10_000, "Ideas"]);
  events = recordActivity(events, policy, { kind: "app-focus", name: "Notes", at: 10_000 + ACTIVITY_MERGE_GAP_MS + 1 }, id);
  assert.equal(events.length, 2, "a gap starts a new stretch");
  let visits: ActivityEvent[] = [];
  for (const at of [0, 1000, 2000]) visits = recordActivity(visits, policy, { kind: "site-visit", url: "https://example.com/a", at }, id);
  assert.deepEqual(visits.map((event) => event.count), [3]);
});

test("the timeline is searchable, expires and is deleted by event, source, time or all", () => {
  const policy = on();
  const now = 100 * DAY;
  let events: ActivityEvent[] = [];
  events = recordActivity(events, policy, { kind: "site-visit", url: "https://docs.example.com/install", title: "Install guide", at: now - 40 * DAY }, id);
  events = recordActivity(events, policy, { kind: "site-visit", url: "https://docs.example.com/api", title: "API reference", at: now - 2 * MIN }, id);
  events = recordActivity(events, policy, { kind: "app-focus", name: "Xcode", windowTitle: "Build log", at: now - MIN }, id);
  assert.deepEqual(searchActivity(events, "install").map((event) => event.title), ["Install guide"]);
  assert.deepEqual(searchActivity(events, "reference docs").map((event) => event.title), ["API reference"]);
  assert.deepEqual(searchActivity(events, "app xcode").map((event) => event.source), ["Xcode"]);
  assert.deepEqual(searchActivity(events, "").map((event) => event.source), ["Xcode", "docs.example.com", "docs.example.com"], "newest first");
  assert.equal(pruneActivity(events, policy, now).length, 2, "30 days by default");
  assert.equal(pruneActivity(events, { ...policy, retentionDays: 90 }, now).length, 3);
  const [newest] = searchActivity(events, "xcode");
  assert.equal(deleteActivity(events, { kind: "event", id: newest!.id }).length, 2);
  assert.equal(deleteActivity(events, { kind: "source", source: "DOCS.example.com" }).length, 1);
  assert.equal(deleteActivity(events, { kind: "since", since: now - 90 * MIN }).length, 1, "removes what happened after the time");
  assert.deepEqual(deleteActivity(events, { kind: "all" }), []);
});

test("memories are plain daily sentences per source, searchable, and go away with their events", () => {
  const policy = on();
  let events: ActivityEvent[] = [];
  const day = Date.UTC(2026, 9, 20, 10, 0, 0);
  for (let minute = 0; minute <= 40; minute += 1) events = recordActivity(events, policy, { kind: "app-focus", name: "Xcode", at: day + minute * MIN }, id);
  events = recordActivity(events, policy, { kind: "app-focus", name: "Xcode", at: day + 300 * MIN }, id);
  for (const [at, title] of [[0, "Guide"], [MIN, "Install"], [DAY, "Guide"]] as const) {
    events = recordActivity(events, policy, { kind: "site-visit", url: `https://docs.example.com/${title.toLowerCase()}`, title, at: day + at }, id);
  }
  const memories = activityMemories(events, 0);
  const texts = memories.map((memory) => `${memory.day} ${memory.text}`);
  assert.ok(texts.includes("2026-10-20 Used Xcode for 40 min (2 stretches)"), texts.join(" | "));
  assert.ok(texts.includes("2026-10-20 Visited docs.example.com 2 times: Install, Guide"), texts.join(" | "));
  assert.ok(texts.includes("2026-10-21 Visited docs.example.com 1 time: Guide"), texts.join(" | "));
  assert.deepEqual(searchActivityMemories(memories, "xcode").map((memory) => memory.source), ["Xcode"]);
  assert.deepEqual(activityMemories(deleteActivity(events, { kind: "source", source: "Xcode" }), 0).map((memory) => memory.source), ["docs.example.com", "docs.example.com"]);
});

test("a stored or edited policy is normalized and bounded", () => {
  assert.deepEqual(normalizeActivityPolicy(undefined), DEFAULT_ACTIVITY_POLICY);
  assert.deepEqual(normalizeActivityPolicy({ enabled: "yes", includedApps: "x", retentionDays: -4 }), { ...DEFAULT_ACTIVITY_POLICY, retentionDays: 1 });
  const policy = normalizeActivityPolicy({ enabled: true, includedApps: ["Xcode", "xcode", " ", 5, "x".repeat(300)], includedSites: ["https://Docs.Example.com/a", "docs.example.com", "not a host", ""], retentionDays: 9999 });
  assert.deepEqual(policy.includedApps, ["Xcode"]);
  assert.deepEqual(policy.includedSites, ["docs.example.com"]);
  assert.equal(policy.retentionDays, 365);
  assert.equal(normalizeActivityPolicy({ includedApps: Array.from({ length: 80 }, (_, index) => `App${index}`) }).includedApps.length, 50);
});

test("the service persists privately, survives a restart, serves the view and deletes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-activity-"));
  try {
    const filePath = join(dir, "activity-timeline.json");
    let clock = 50 * DAY;
    let changes = 0;
    const open = () => createActivityTimelineService({ filePath, now: () => clock, newId: id, onChanged: () => void changes++ });
    const service = await open();
    assert.equal(service.state().recording, false);
    service.recordSiteVisit({ url: "https://docs.example.com/a", title: "A" });
    service.observeApp({ name: "Xcode", windowTitle: "x" });
    assert.equal(service.state().eventCount, 0, "off by default");
    await service.setPolicy({ enabled: true, includedSites: ["docs.example.com"], includedApps: ["Xcode"] });
    assert.equal(service.state().recording, true);
    service.recordSiteVisit({ url: "https://docs.example.com/a?x=1", title: "A" });
    clock += MIN;
    service.observeApp({ name: "Xcode", bundleId: "com.apple.dt.Xcode", windowTitle: "Build" });
    service.observeApp(null);
    await service.flush();
    assert.equal(service.state().eventCount, 2);
    assert.equal(((await stat(filePath)).mode & 0o777).toString(8), "600", "readable by the user only");
    const saved = JSON.parse(await readFile(filePath, "utf8"));
    assert.equal(JSON.stringify(saved).includes("x=1"), false);

    const restarted = await open();
    assert.equal(restarted.state().eventCount, 2);
    assert.equal(restarted.state().policy.enabled, true);
    assert.equal(restarted.view({ text: "build" }).events.length, 1);
    assert.ok(restarted.view().memories.some((memory) => memory.text.startsWith("Used Xcode")));
    await restarted.setPolicy({ paused: true });
    restarted.recordSiteVisit({ url: "https://docs.example.com/b", title: "B" });
    assert.equal(restarted.state().eventCount, 2, "paused records nothing");
    assert.equal(restarted.state().recording, false);
    await restarted.setPolicy({ paused: false });
    assert.equal((await restarted.delete({ kind: "source", source: "Xcode" })).eventCount, 1);
    assert.equal((await restarted.delete({ kind: "all" })).eventCount, 0);
    assert.ok(changes > 4);

    await writeFile(filePath, "{broken", "utf8");
    const afterCorruption = await open();
    assert.deepEqual([afterCorruption.state().policy.enabled, afterCorruption.state().eventCount], [false, 0], "an unreadable file starts empty and off");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("the app sampler runs only while recording with an included app and never reports Orvlet, forbidden apps or a locked screen", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-activity-"));
  try {
    const service = await createActivityTimelineService({ filePath: join(dir, "a.json"), now: () => 1000, newId: id });
    let front: { pid: number; name: string; bundleId?: string; windowTitle?: string } | null = { pid: 7, name: "Xcode", windowTitle: "Build" };
    let reads = 0;
    let locked = false;
    const sampler = createActivityTimelineSampler({
      service,
      readFrontmost: async () => { reads += 1; return front; },
      hostPids: [4242],
      isForbidden: (app) => app.bundleId === "com.apple.keychainaccess",
      isScreenLocked: () => locked,
    });
    await sampler.tick();
    assert.equal(reads, 0, "off: nothing is read");
    await service.setPolicy({ enabled: true, includedSites: ["docs.example.com"] });
    await sampler.tick();
    assert.equal(reads, 0, "no app is included: nothing is read");
    await service.setPolicy({ includedApps: ["Xcode", "Keychain Access"] });
    locked = true;
    await sampler.tick();
    assert.equal(reads, 0, "a locked screen is not sampled");
    locked = false;
    await sampler.tick();
    assert.deepEqual([reads, service.state().eventCount], [1, 1]);
    front = { pid: 4242, name: "Xcode" };
    await sampler.tick();
    front = { pid: 9, name: "Keychain Access", bundleId: "com.apple.keychainaccess" };
    await sampler.tick();
    front = { pid: 10, name: "Mail" };
    await sampler.tick();
    assert.equal(service.state().eventCount, 1, "Orvlet, a forbidden app and an app that is not included add nothing");
    await service.setPolicy({ paused: true });
    front = { pid: 7, name: "Xcode" };
    const before = reads;
    await sampler.tick();
    assert.equal(reads, before, "paused: nothing is read");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("delete scopes from a renderer are validated", () => {
  assert.deepEqual(parseActivityDeleteScope({ kind: "all" }), { kind: "all" });
  assert.deepEqual(parseActivityDeleteScope({ kind: "since", since: 5 }), { kind: "since", since: 5 });
  assert.deepEqual(parseActivityDeleteScope({ kind: "event", id: "a" }), { kind: "event", id: "a" });
  for (const bad of [null, "all", {}, { kind: "since", since: "x" }, { kind: "event" }, { kind: "source", source: "" }, { kind: "everything" }]) {
    assert.equal(parseActivityDeleteScope(bad), undefined, JSON.stringify(bad));
  }
});
