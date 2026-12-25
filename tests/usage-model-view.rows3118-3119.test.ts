// Run with: pnpm exec tsx --test tests/usage-model-view.rows3118-3119.test.ts
// Rows 3118 and 3119: Map to (tokens and cost move under another model's name and price, reversible) and
// the model filter (hide listed / show only listed, optionally scoped to a provider, invalid entries flagged).
import assert from "node:assert/strict";
import test from "node:test";
import { appUsageSnapshotSchema } from "../packages/shared/src/usage-stats.ts";
import { applyUsageModelView, isValidUsageModelEntry, isValidUsageModelIdentity, parseUsageModelEntries, usageModelIdentityKey, usageModelViewSchema, type UsageCatalogModel } from "../packages/shared/src/usage-model-view.ts";

const row = (modelId: string, providerId: string, totals: { input: number; output: number; read: number; write: number; cost: number | null }) => ({
  modelId, providerId, cacheReadTokens: totals.read, cacheCreationTokens: totals.write,
  totalTokens: totals.input + totals.output, inputTokens: totals.input, outputTokens: totals.output, requestCount: 2, share: 0,
  costUsd: totals.cost, unpricedTokens: totals.cost === null ? totals.input + totals.output : 0,
});
const snapshot = appUsageSnapshotSchema.parse({
  range: "7d", generatedAt: 1, timeZone: "UTC", source: "agent-db",
  summary: {
    totalTokens: 3_700_000, inputTokens: 3_000_000, outputTokens: 700_000, reasoningTokens: 0, cacheCreationTokens: 300_000, cacheReadTokens: 1_000_000, cacheHitRate: 1 / 3,
    totalSessions: 3, totalTurns: 6, toolCallCount: 0, toolErrorRate: 0, modelErrorRate: 0, avgTimeToFirstTokenMs: null, avgTurnDurationMs: null,
    activeDays: 1, currentStreakDays: 1, longestSessionMs: 0, longestStreakDays: 1, peakDayTokens: 1, favoriteModel: null, costUsd: 5, unpricedTokens: 1_100_000,
  },
  heatmap: { startDate: null, endDate: null, maxTokens: 0, weeks: [] },
  dailyModelUsage: [{ date: "2026-11-01", models: [
    { modelId: "alpha", providerId: "p1", totalTokens: 2_000_000 },
    { modelId: "beta", providerId: "p2", totalTokens: 600_000 },
    { modelId: "local", providerId: "p1", totalTokens: 1_100_000 },
  ] }],
  models: [
    row("alpha", "p1", { input: 1_500_000, output: 500_000, read: 600_000, write: 100_000, cost: 5 }),
    row("beta", "p2", { input: 400_000, output: 200_000, read: 100_000, write: 200_000, cost: null }),
    row("local", "p1", { input: 1_100_000, output: 0, read: 300_000, write: 0, cost: null }),
  ],
  tools: [],
});
const CATALOG: UsageCatalogModel[] = [
  { providerId: "p1", modelId: "alpha", price: { inputPerMillion: 2, outputPerMillion: 10, cachedInputPerMillion: 0.2, cacheWritePerMillion: 4 } },
  { providerId: "p2", modelId: "beta" },
];
const view = (partial: Partial<ReturnType<typeof usageModelViewSchema.parse>>) => usageModelViewSchema.parse(partial);

test("no filter and no mapping leaves the snapshot untouched", () => {
  const result = applyUsageModelView(snapshot, view({}), CATALOG);
  assert.equal(result.active, false);
  assert.equal(result.snapshot, snapshot);
});

test("Map to: beta's tokens and cost move under alpha's name and price (cache read and write at their own rates); removing the mapping restores beta", () => {
  const mapped = applyUsageModelView(snapshot, view({ map: { beta: "alpha" } }), CATALOG);
  assert.deepEqual(mapped.snapshot.models.map((m) => m.modelId), ["alpha", "local"]);
  const alpha = mapped.snapshot.models[0]!;
  assert.equal(alpha.totalTokens, 2_000_000 + 600_000);
  assert.deepEqual(alpha.mappedFrom, ["beta"]);
  // beta: 100k uncached*2 + 100k read*0.2 + 200k write*4 + 200k out*10 per million = 0.2+0.02+0.8+2.0 = 3.02
  const betaAsAlpha = 0.1 * 2 + 0.1 * 0.2 + 0.2 * 4 + 0.2 * 10;
  assert.ok(Math.abs((alpha.costUsd ?? 0) - (5 + betaAsAlpha)) < 1e-9, String(alpha.costUsd));
  assert.equal(mapped.snapshot.summary.unpricedTokens, 1_100_000, "only local stays unpriced");
  assert.equal(mapped.snapshot.summary.totalTokens, snapshot.summary.totalTokens);
  assert.equal(mapped.snapshot.summary.favoriteModel?.modelId, "alpha");
  assert.deepEqual(mapped.snapshot.dailyModelUsage[0]!.models.map((m) => [m.modelId, m.totalTokens]), [["alpha", 2_600_000], ["local", 1_100_000]]);
  // Reversible: the stored usage never changed.
  const restored = applyUsageModelView(snapshot, view({}), CATALOG);
  assert.deepEqual(restored.snapshot.models.map((m) => m.modelId), ["alpha", "beta", "local"]);
});

test("Map to a model with no price makes the moved tokens unpriced", () => {
  const mapped = applyUsageModelView(snapshot, view({ map: { alpha: "beta" } }), CATALOG);
  const beta = mapped.snapshot.models.find((m) => m.modelId === "beta")!;
  assert.equal(beta.costUsd, null);
  assert.equal(mapped.snapshot.summary.costUsd, null);
  assert.equal(beta.unpricedTokens, 2_000_000 + 600_000);
});

test("filter: hide listed, show only listed, scoped to a provider; a mapped model keeps its filter", () => {
  const hide = applyUsageModelView(snapshot, view({ filter: { mode: "hide", entries: ["beta"] } }), CATALOG);
  assert.deepEqual(hide.snapshot.models.map((m) => m.modelId), ["alpha", "local"]);
  assert.deepEqual(hide.hiddenModelIds, ["beta"]);
  assert.equal(hide.snapshot.summary.totalTokens, 2_000_000 + 1_100_000);
  assert.deepEqual(hide.snapshot.dailyModelUsage[0]!.models.map((m) => m.modelId), ["alpha", "local"]);

  const only = applyUsageModelView(snapshot, view({ filter: { mode: "only", entries: ["alpha"] } }), CATALOG);
  assert.deepEqual(only.snapshot.models.map((m) => m.modelId), ["alpha"]);

  const scoped = applyUsageModelView(snapshot, view({ filter: { mode: "hide", entries: ["p2/alpha", "p1/local"] } }), CATALOG);
  assert.deepEqual(scoped.snapshot.models.map((m) => m.modelId), ["alpha", "beta"], "p2/alpha matches nothing; p1/local hides local");

  // beta is hidden and mapped to alpha: its usage stays hidden, it is not moved under alpha.
  const hiddenMapped = applyUsageModelView(snapshot, view({ filter: { mode: "hide", entries: ["beta"] }, map: { beta: "alpha" } }), CATALOG);
  assert.equal(hiddenMapped.snapshot.models.find((m) => m.modelId === "alpha")!.totalTokens, 2_000_000);
});

test("invalid entries are ignored and flagged; entries parse from commas and lines", () => {
  const result = applyUsageModelView(snapshot, view({ filter: { mode: "hide", entries: ["", "/bad", "a//b", "beta", "x\u0001y"] }, map: { "/oops": "alpha" } }), CATALOG);
  assert.deepEqual(result.invalidEntries, ["", "/bad", "a//b", "x\u0001y"]);
  assert.deepEqual(result.invalidMappings, ["/oops → alpha"]);
  assert.deepEqual(result.snapshot.models.map((m) => m.modelId), ["alpha", "local"], "the valid entry still applies");
  assert.deepEqual(parseUsageModelEntries("beta, p1/alpha\n\n  local  ,"), ["beta", "p1/alpha", "local"]);
});

// Two providers serving one model name (the reproduced `p1/same-model 100` + `p2/same-model 900`
// case): the pair stays separate in the totals and the daily trend unless an entry/mapping names it.
const sameNameSnapshot = appUsageSnapshotSchema.parse({
  ...snapshot,
  summary: {
    ...snapshot.summary,
    totalTokens: 1_000, inputTokens: 1_000, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0,
    costUsd: 0, unpricedTokens: 0, favoriteModel: null,
  },
  dailyModelUsage: [{ date: "2026-11-01", models: [
    { modelId: "same-model", providerId: "p1", totalTokens: 100 },
    { modelId: "same-model", providerId: "p2", totalTokens: 900 },
  ] }],
  models: [
    row("same-model", "p1", { input: 100, output: 0, read: 0, write: 0, cost: 0 }),
    row("same-model", "p2", { input: 900, output: 0, read: 0, write: 0, cost: 0 }),
  ],
});
const SAME_CATALOG: UsageCatalogModel[] = [
  { providerId: "p1", modelId: "same-model", price: { inputPerMillion: 2 } },
  { providerId: "p2", modelId: "same-model" },
];

test("the same model name under two providers stays separate in the totals and the daily trend", () => {
  const totals = new Map(sameNameSnapshot.models.map((m) => [`${m.providerId}/${m.modelId}`, m.totalTokens]));
  assert.deepEqual([...totals], [["p1/same-model", 100], ["p2/same-model", 900]]);
  const daily = new Map(sameNameSnapshot.dailyModelUsage[0]!.models.map((m) => [`${m.providerId}/${m.modelId}`, m.totalTokens]));
  assert.deepEqual([...daily], [["p1/same-model", 100], ["p2/same-model", 900]]);

  const hideP2 = applyUsageModelView(sameNameSnapshot, view({ filter: { mode: "hide", entries: ["p2/same-model"] } }), SAME_CATALOG);
  assert.deepEqual(hideP2.snapshot.models.map((m) => [m.providerId, m.modelId, m.totalTokens]), [["p1", "same-model", 100]]);
  assert.deepEqual(hideP2.snapshot.dailyModelUsage[0]!.models.map((m) => [m.providerId, m.modelId, m.totalTokens]), [["p1", "same-model", 100]]);
  assert.equal(hideP2.snapshot.summary.totalTokens, 100, "hiding p2 leaves p1's 100, not their 1000 sum");

  const onlyP1 = applyUsageModelView(sameNameSnapshot, view({ filter: { mode: "only", entries: ["p1/same-model"] } }), SAME_CATALOG);
  assert.deepEqual(onlyP1.snapshot.models.map((m) => [m.providerId, m.modelId, m.totalTokens]), [["p1", "same-model", 100]]);
  assert.deepEqual(onlyP1.snapshot.dailyModelUsage[0]!.models.map((m) => [m.providerId, m.modelId, m.totalTokens]), [["p1", "same-model", 100]]);

  // A bare entry still names every provider serving that model.
  const bare = applyUsageModelView(sameNameSnapshot, view({ filter: { mode: "hide", entries: ["same-model"] } }), SAME_CATALOG);
  assert.equal(bare.snapshot.models.length, 0);
});

test("a mapped model keeps its provider-scoped filter in the totals and the daily trend", () => {
  const hiddenSource = applyUsageModelView(sameNameSnapshot, view({
    filter: { mode: "hide", entries: ["p2/same-model"] },
    map: { "p2/same-model": "p1/same-model" },
  }), SAME_CATALOG);
  assert.deepEqual(hiddenSource.snapshot.models.map((m) => [m.providerId, m.modelId, m.totalTokens]), [["p1", "same-model", 100]]);
  assert.deepEqual(hiddenSource.snapshot.dailyModelUsage[0]!.models.map((m) => [m.providerId, m.modelId, m.totalTokens]), [["p1", "same-model", 100]]);

  // Hiding the target must not hide the still-visible source that is mapped onto it.
  const hiddenTarget = applyUsageModelView(sameNameSnapshot, view({
    filter: { mode: "hide", entries: ["p1/same-model"] },
    map: { "p2/same-model": "p1/same-model" },
  }), SAME_CATALOG);
  assert.deepEqual(hiddenTarget.snapshot.models.map((m) => [m.providerId, m.modelId, m.totalTokens]), [["p1", "same-model", 900]]);
  assert.deepEqual(hiddenTarget.snapshot.dailyModelUsage[0]!.models.map((m) => [m.providerId, m.modelId, m.totalTokens]), [["p1", "same-model", 900]]);
});

// Internal identity pairs, not `provider/model` strings: a literal model id may itself contain the
// same slash-bearing text as another row's qualified key.
const slashCollisionSnapshot = appUsageSnapshotSchema.parse({
  ...sameNameSnapshot,
  summary: {
    ...sameNameSnapshot.summary,
    totalTokens: 1_000, inputTokens: 1_000, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0,
    costUsd: 0, unpricedTokens: 0, favoriteModel: null,
  },
  dailyModelUsage: [{ date: "2026-11-01", models: [
    { modelId: "p2/same-model", providerId: "p1", totalTokens: 100 },
    { modelId: "same-model", providerId: "p2", totalTokens: 900 },
  ] }],
  models: [
    row("p2/same-model", "p1", { input: 100, output: 0, read: 0, write: 0, cost: 0 }),
    row("same-model", "p2", { input: 900, output: 0, read: 0, write: 0, cost: 0 }),
  ],
});
const SLASH_CATALOG: UsageCatalogModel[] = [
  { providerId: "p1", modelId: "p2/same-model" },
  { providerId: "p2", modelId: "same-model" },
];

test("slash-bearing literal model ids and provider/model text have distinct internal identities", () => {
  assert.notEqual(
    usageModelIdentityKey({ providerId: "p1", modelId: "p2/same-model" }),
    usageModelIdentityKey({ providerId: "p2", modelId: "same-model" }),
  );

  // Only the p1 row with literal id "p2/same-model" moves to p2/same-model; the p2 row stays its own.
  const exact = view({
    exactMappings: [{
      source: { providerId: "p1", modelId: "p2/same-model" },
      target: { providerId: "p2", modelId: "same-model" },
    }],
  });
  const mapped = applyUsageModelView(slashCollisionSnapshot, exact, SLASH_CATALOG);
  assert.deepEqual(mapped.snapshot.models.map((m) => [m.providerId, m.modelId, m.totalTokens]), [["p2", "same-model", 1_000]]);
  assert.deepEqual(mapped.snapshot.dailyModelUsage[0]!.models.map((m) => [m.providerId, m.modelId, m.totalTokens]), [["p2", "same-model", 1_000]]);
});

const precedenceSnapshot = appUsageSnapshotSchema.parse({
  ...sameNameSnapshot,
  summary: {
    ...sameNameSnapshot.summary,
    totalTokens: 1_030, inputTokens: 1_030, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0,
    costUsd: 0, unpricedTokens: 0, favoriteModel: null,
  },
  dailyModelUsage: [{ date: "2026-11-01", models: [
    { modelId: "same-model", providerId: "p1", totalTokens: 100 },
    { modelId: "same-model", providerId: "p2", totalTokens: 900 },
    { modelId: "dest-a", providerId: "p1", totalTokens: 10 },
    { modelId: "dest-b", providerId: "p2", totalTokens: 20 },
  ] }],
  models: [
    row("same-model", "p1", { input: 100, output: 0, read: 0, write: 0, cost: 0 }),
    row("same-model", "p2", { input: 900, output: 0, read: 0, write: 0, cost: 0 }),
    row("dest-a", "p1", { input: 10, output: 0, read: 0, write: 0, cost: 0 }),
    row("dest-b", "p2", { input: 20, output: 0, read: 0, write: 0, cost: 0 }),
  ],
});
const PRECEDENCE_CATALOG: UsageCatalogModel[] = [
  { providerId: "p1", modelId: "same-model" },
  { providerId: "p2", modelId: "same-model" },
  { providerId: "p1", modelId: "dest-a" },
  { providerId: "p2", modelId: "dest-b" },
];

test("exact qualified mapping wins over a bare mapping in both insertion orders", () => {
  const entries = [
    ["p1/same-model", "dest-a"],
    ["same-model", "dest-b"],
  ] as const;
  for (const ordered of [entries, [...entries].reverse()]) {
    const mapped = applyUsageModelView(precedenceSnapshot, view({ map: Object.fromEntries(ordered) }), PRECEDENCE_CATALOG);
    const totals = new Map(mapped.snapshot.models.map((m) => [`${m.providerId}/${m.modelId}`, m.totalTokens]));
    assert.equal(totals.get("p1/dest-a"), 110, "the p1 row uses the qualified target");
    assert.equal(totals.get("p2/dest-b"), 920, "the p2 row uses the bare wildcard target");
    assert.equal(totals.get("p1/same-model"), undefined);
    assert.equal(totals.get("p2/same-model"), undefined);
    const daily = new Map(mapped.snapshot.dailyModelUsage[0]!.models.map((m) => [`${m.providerId}/${m.modelId}`, m.totalTokens]));
    assert.equal(daily.get("p1/dest-a"), 110);
    assert.equal(daily.get("p2/dest-b"), 920);
  }
});

test("a bare target that becomes ambiguous is ignored and kept for correction", () => {
  const sourceSnapshot = appUsageSnapshotSchema.parse({
    ...sameNameSnapshot,
    summary: {
      ...sameNameSnapshot.summary,
      totalTokens: 150, inputTokens: 150, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0,
      costUsd: 0, unpricedTokens: 0, favoriteModel: null,
    },
    dailyModelUsage: [{ date: "2026-11-01", models: [
      { modelId: "other", providerId: "p0", totalTokens: 100 },
      { modelId: "same-model", providerId: "p1", totalTokens: 50 },
    ] }],
    models: [
      row("other", "p0", { input: 100, output: 0, read: 0, write: 0, cost: 0 }),
      row("same-model", "p1", { input: 50, output: 0, read: 0, write: 0, cost: 0 }),
    ],
  });
  const saved = view({ map: { other: "same-model" } });
  const before = applyUsageModelView(sourceSnapshot, saved, [{ providerId: "p1", modelId: "same-model" }]);
  assert.deepEqual(before.invalidMappings, []);
  assert.deepEqual(before.snapshot.models.map((m) => [m.modelId, m.totalTokens]), [["same-model", 150]]);

  // A later provider introduces the same name: the saved bare target no longer names one identity.
  const after = applyUsageModelView(sourceSnapshot, saved, [
    { providerId: "p1", modelId: "same-model" },
    { providerId: "p2", modelId: "same-model" },
  ]);
  assert.deepEqual(after.snapshot.models.map((m) => [m.providerId, m.modelId, m.totalTokens]), [
    ["p0", "other", 100],
    ["p1", "same-model", 50],
  ]);
  assert.equal(after.invalidMappings.length, 1);
  assert.match(after.invalidMappings[0]!, /matches 2 providers/u);
  assert.deepEqual(saved.map, { other: "same-model" }, "the stored setting is not rewritten or repinned");
});

test("an unknown-provider source maps only the unknown row, never a known row with the same name", () => {
  const unknownSnapshot = appUsageSnapshotSchema.parse({
    ...sameNameSnapshot,
    summary: {
      ...sameNameSnapshot.summary,
      totalTokens: 1_010, inputTokens: 1_010, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0,
      costUsd: 0, unpricedTokens: 0, favoriteModel: null,
    },
    dailyModelUsage: [{ date: "2026-11-01", models: [
      { modelId: "same-model", totalTokens: 100 },
      { modelId: "same-model", providerId: "p1", totalTokens: 900 },
      { modelId: "dest", providerId: "p1", totalTokens: 10 },
    ] }],
    models: [
      { modelId: "same-model", totalTokens: 100, inputTokens: 100, outputTokens: 0, requestCount: 1, share: 0, costUsd: 0, unpricedTokens: 0 },
      row("same-model", "p1", { input: 900, output: 0, read: 0, write: 0, cost: 0 }),
      row("dest", "p1", { input: 10, output: 0, read: 0, write: 0, cost: 0 }),
    ],
  });
  const mapped = applyUsageModelView(unknownSnapshot, view({
    exactMappings: [{
      source: { providerId: null, modelId: "same-model" },
      target: { providerId: "p1", modelId: "dest" },
    }],
  }), [{ providerId: "p1", modelId: "dest" }]);
  const totals = new Map(mapped.snapshot.models.map((m) => [`${m.providerId ?? "unknown"}/${m.modelId}`, m.totalTokens]));
  assert.equal(totals.get("p1/same-model"), 900, "the known-provider row is untouched");
  assert.equal(totals.get("p1/dest"), 110, "only the unknown row moved");
  const daily = new Map(mapped.snapshot.dailyModelUsage[0]!.models.map((m) => [`${m.providerId ?? "unknown"}/${m.modelId}`, m.totalTokens]));
  assert.equal(daily.get("p1/same-model"), 900);
  assert.equal(daily.get("p1/dest"), 110);
});

test("absolute-path model ids are refused consistently by entries, identities and saved targets", () => {
  assert.equal(isValidUsageModelEntry("/Users/p1/models/llama"), false);
  assert.equal(isValidUsageModelIdentity({ providerId: "p1", modelId: "/Users/p1/models/llama" }), false);
  const mapped = applyUsageModelView(snapshot, view({
    exactMappings: [{
      source: { providerId: "p1", modelId: "alpha" },
      target: { providerId: "p1", modelId: "/Users/p1/models/llama" },
    }],
  }), [...CATALOG, { providerId: "p1", modelId: "/Users/p1/models/llama" }]);
  assert.deepEqual(mapped.snapshot.models.map((m) => m.modelId), ["alpha", "beta", "local"]);
  assert.equal(mapped.invalidMappings.length, 1);
  assert.match(mapped.invalidMappings[0]!, /invalid model identity/u);
});

test("conflicting exact mappings stay inactive through three duplicates and block legacy fallback", () => {
  const source = { providerId: "p1", modelId: "same-model" };
  const targets = [{ providerId: "p1", modelId: "dest-a" }, { providerId: "p2", modelId: "dest-b" }];
  for (const order of [[0, 1, 0], [1, 0, 1]]) {
    const result = applyUsageModelView(precedenceSnapshot, view({
      map: { "same-model": "dest-b" },
      exactMappings: order.map((index) => ({ source, target: targets[index]! })),
    }), PRECEDENCE_CATALOG);
    assert.equal(result.snapshot.models.find((model) => model.providerId === "p1" && model.modelId === "same-model")?.totalTokens, 100);
    assert.match(result.invalidMappings[0]!, /conflicting exact mappings/u);
    assert.equal(result.snapshot.dailyModelUsage[0]!.models.find((model) => model.providerId === "p1" && model.modelId === "same-model")?.totalTokens, 100);
  }
});

test("an exact self-target suppresses a legacy wildcard only for its own identity", () => {
  const source = { providerId: "p1", modelId: "same-model" };
  const saved = view({ map: { "same-model": "dest-b" }, exactMappings: [{ source, target: source }] });
  const result = applyUsageModelView(precedenceSnapshot, saved, PRECEDENCE_CATALOG);
  assert.deepEqual(result.invalidMappings, []);
  assert.equal(result.snapshot.models.find((model) => model.providerId === "p1" && model.modelId === "same-model")?.totalTokens, 100);
  assert.equal(result.snapshot.models.find((model) => model.modelId === "dest-b")?.totalTokens, 920);
  assert.equal(result.snapshot.dailyModelUsage[0]!.models.find((model) => model.modelId === "dest-b")?.totalTokens, 920);
  assert.deepEqual(saved.map, { "same-model": "dest-b" });
});

test("hide mode preserves unknown model rows while only mode excludes them", () => {
  const unknown = appUsageSnapshotSchema.parse({ ...sameNameSnapshot,
    models: [...sameNameSnapshot.models, { ...sameNameSnapshot.models[0], modelId: null, providerId: null, totalTokens: 50 }],
    dailyModelUsage: [{ date: "2026-11-01", models: [...sameNameSnapshot.dailyModelUsage[0]!.models, { modelId: null, totalTokens: 50 }] }],
  });
  const hidden = applyUsageModelView(unknown, view({ filter: { mode: "hide", entries: ["p2/same-model"] } }));
  assert.equal(hidden.snapshot.summary.totalTokens, 150);
  assert.equal(hidden.snapshot.dailyModelUsage[0]!.models.find((model) => model.modelId === null)?.totalTokens, 50);
  const only = applyUsageModelView(unknown, view({ filter: { mode: "only", entries: ["p1/same-model"] } }));
  assert.equal(only.snapshot.summary.totalTokens, 100);
  assert.equal(only.snapshot.dailyModelUsage[0]!.models.length, 1);
});

test("legacy target text cannot switch from a slash-bearing literal id to a new qualified pair", () => {
  const saved = view({ map: { "p2/same-model": "p2/same-model" } });
  // The source text has qualified precedence, but the target text is ambiguous between a literal
  // model id at p1 and a qualified pair at p2. Only an exact editor choice may pick either target.
  for (const catalog of [SLASH_CATALOG, [...SLASH_CATALOG].reverse()]) {
    const result = applyUsageModelView(slashCollisionSnapshot, saved, catalog);
    assert.equal(result.snapshot, slashCollisionSnapshot);
    assert.match(result.invalidMappings[0]!, /matches 2 providers or model identities/u);
    assert.deepEqual(saved.map, { "p2/same-model": "p2/same-model" });
  }
});
