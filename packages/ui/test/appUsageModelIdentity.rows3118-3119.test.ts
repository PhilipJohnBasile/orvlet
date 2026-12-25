// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/appUsageModelIdentity.rows3118-3119.test.ts
// Rows 3118 and 3119: two providers serving one model name keep distinct chart keys and labels,
// and the Map-to editor keys rows by an internal identity pair rather than `provider/model` text.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement, useState } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createRoot } from "react-dom/client";
import { appUsageSnapshotSchema, type AppUsageSnapshot } from "@orvlet/shared";
import { DatabaseSync } from "node:sqlite";
import { runSqliteSessionMigrations } from "../../../apps/orvlet-cli/packages/adapters/src/storage/session-store/migration-runner.js";
import { queryAppUsage, recordModelUsage } from "../../../apps/orvlet-cli/packages/adapters/src/storage/session-store/repositories/usage.js";
import { buildAppUsageSnapshot } from "../../../apps/orvlet-cli/packages/bootstrap/src/orvlet-protocol/usage-stats-builder.js";
import { usageModelViewSchema, type UsageModelView } from "@orvlet/shared/usage-model-view";
import { applyUsageModelView, EMPTY_USAGE_MODEL_VIEW, usageModelIdentityKey, type UsageCatalogModel } from "@orvlet/shared/usage-model-view";
import { UsageModelViewControls } from "../src/settings/usage-stats/UsageModelViewControls.js";
import { buildAppUsageDailyModelChartViewModel } from "../src/settings/usage-stats/AppUsageDailyModelTrendChart.js";
import { AppUsageDailyModelTrendChart } from "../src/settings/usage-stats/AppUsageDailyModelTrendChart.js";
import { buildAppUsageModelPieChartViewModel } from "../src/settings/usage-stats/appUsageModelPieChartViewModel.js";
import { AppUsageCostSection } from "../src/settings/usage-stats/AppUsageCostSection.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";

const intl = { formatMessage: ({ id }: { id: string }) => id } as never;

async function chooseRadixOption(trigger: HTMLElement, label: string) {
  testDom.window.HTMLElement.prototype.scrollIntoView = () => {};
  await act(async () =>
    trigger.dispatchEvent(new testDom.window.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })),
  );
  const option = [...testDom.window.document.querySelectorAll<HTMLElement>('[role="option"]')].find(
    (candidate) => candidate.textContent?.trim() === label,
  );
  assert.ok(option, `option ${label} is offered`);
  await act(async () => option.dispatchEvent(new testDom.window.MouseEvent("click", { bubbles: true })));
}

function model(modelId: string, providerId: string | null | undefined, totalTokens: number) {
  return {
    modelId,
    ...(providerId === undefined ? {} : { providerId }),
    totalTokens,
    inputTokens: totalTokens,
    outputTokens: 0,
    requestCount: 1,
    share: 0,
    costUsd: null,
    unpricedTokens: totalTokens,
  };
}

function snapshot(overrides: Partial<AppUsageSnapshot>): AppUsageSnapshot {
  return {
    range: "7d",
    generatedAt: 1,
    timeZone: "UTC",
    source: "agent-db",
    summary: {
      totalTokens: 0, inputTokens: 0, outputTokens: 0, reasoningTokens: 0, cacheCreationTokens: 0,
      cacheReadTokens: 0, cacheHitRate: 0, totalSessions: 0, totalTurns: 0, toolCallCount: 0,
      toolErrorRate: 0, modelErrorRate: 0, avgTimeToFirstTokenMs: null, avgTurnDurationMs: null,
      activeDays: 0, currentStreakDays: 0, longestSessionMs: 0, longestStreakDays: 0, peakDayTokens: 0,
      favoriteModel: null,
    },
    heatmap: { startDate: null, endDate: null, maxTokens: 0, weeks: [] },
    dailyModelUsage: [{ date: "2026-11-01", models: [] }],
    models: [],
    tools: [],
    ...overrides,
  };
}

test("two providers serving one model name get separate chart keys, labels and daily series", () => {
  const day = { date: "2026-11-01", models: [
    { modelId: "same-model", providerId: "p1", totalTokens: 100 },
    { modelId: "same-model", providerId: "p2", totalTokens: 900 },
  ] };
  const value = snapshot({
    dailyModelUsage: [day],
    models: [model("same-model", "p1", 100), model("same-model", "p2", 900)],
  });
  const view = buildAppUsageDailyModelChartViewModel({ intl, locale: "en-US", snapshot: value });
  assert.deepEqual(view.modelKeys.map((key) => key.label), ["same-model (p1)", "same-model (p2)"]);
  assert.equal(view.chartData[0]![view.modelKeys[0]!.key], 100);
  assert.equal(view.chartData[0]![view.modelKeys[1]!.key], 900);

  const pie = buildAppUsageModelPieChartViewModel({ intl, snapshot: value });
  assert.deepEqual(pie.chartData.map((slice) => slice.label), ["same-model (p1)", "same-model (p2)"]);
});

test("a legacy daily row without a provider keeps the unknown identity and is never inferred", () => {
  const knownProvider = snapshot({
    dailyModelUsage: [{ date: "2026-11-01", models: [{ modelId: "solo", totalTokens: 100 }] }],
    models: [model("solo", "p1", 100)],
  });
  const knownView = buildAppUsageDailyModelChartViewModel({ intl, locale: "en-US", snapshot: knownProvider });
  assert.equal(knownView.chartData[0]![knownView.modelKeys[0]!.key], 0, "the omitted provider is not guessed as p1");

  const ambiguous = snapshot({
    dailyModelUsage: [{ date: "2026-11-01", models: [{ modelId: "same-model", totalTokens: 900 }] }],
    models: [model("same-model", "p1", 100), model("same-model", "p2", 900)],
  });
  const ambiguousView = buildAppUsageDailyModelChartViewModel({ intl, locale: "en-US", snapshot: ambiguous });
  assert.equal(ambiguousView.chartData[0]![ambiguousView.modelKeys[0]!.key], 0, "an omitted provider is not assigned to p1");
  assert.equal(ambiguousView.chartData[0]![ambiguousView.modelKeys[1]!.key], 0, "an omitted provider is not assigned to p2");

  const unknownBoth = snapshot({
    dailyModelUsage: [{ date: "2026-11-01", models: [{ modelId: "solo", totalTokens: 100 }] }],
    models: [model("solo", undefined, 100)],
  });
  const unknownView = buildAppUsageDailyModelChartViewModel({ intl, locale: "en-US", snapshot: unknownBoth });
  assert.equal(unknownView.chartData[0]![unknownView.modelKeys[0]!.key], 100, "unknown identity matches unknown identity");
});

test("the Map-to editor keys rows by an internal identity and exposes qualified accessibility names", () => {
  const value = snapshot({
    dailyModelUsage: [{ date: "2026-11-01", models: [
      { modelId: "same-model", providerId: "p1", totalTokens: 100 },
      { modelId: "same-model", providerId: "p2", totalTokens: 900 },
    ] }],
    models: [model("same-model", "p1", 100), model("same-model", "p2", 900)],
  });
  const result = applyUsageModelView(value, EMPTY_USAGE_MODEL_VIEW);
  const html = renderToStaticMarkup(createElement(UsageModelViewControls, {
    view: EMPTY_USAGE_MODEL_VIEW,
    result,
    rawSnapshot: value,
    catalog: [],
    onChange: () => {},
  }));
  const identityAttributes = html.match(/data-model="[^"]*"/gu) ?? [];
  assert.equal(identityAttributes.length, 2);
  assert.equal(new Set(identityAttributes).size, 2, "each row has its own internal identity key");
  assert.match(html, /data-model-id="same-model"/u);
  assert.match(html, /aria-label="Map same-model \(p1\) to"/u);
  assert.match(html, /aria-label="Map same-model \(p2\) to"/u);
  assert.match(html, /same-model \(p1\)/u);
  assert.match(html, /same-model \(p2\)/u);
});

test("a real Map-to change event keeps the other provider's row unchanged and Undo restores it", async () => {
  const value = snapshot({
    dailyModelUsage: [{ date: "2026-11-01", models: [
      { modelId: "p2/same-model", providerId: "p1", totalTokens: 100 },
      { modelId: "same-model", providerId: "p2", totalTokens: 900 },
      { modelId: "dest", providerId: "p2", totalTokens: 10 },
    ] }],
    models: [model("p2/same-model", "p1", 100), model("same-model", "p2", 900), model("dest", "p2", 10)],
  });
  const catalog: UsageCatalogModel[] = [
    { providerId: "p1", modelId: "p2/same-model" },
    { providerId: "p2", modelId: "same-model" },
    { providerId: "p2", modelId: "dest" },
  ];
  const source = { providerId: "p1", modelId: "p2/same-model" } as const;
  const sourceKey = usageModelIdentityKey(source);
  const target = { providerId: "p2", modelId: "dest" } as const;
  let latest = EMPTY_USAGE_MODEL_VIEW;
  function Harness() {
    const [view, setView] = useState(EMPTY_USAGE_MODEL_VIEW);
    latest = view;
    const result = applyUsageModelView(value, view, catalog);
    return createElement(UsageModelViewControls, { view, result, rawSnapshot: value, catalog, onChange: setView });
  }
  const host = testDom.window.document.createElement("div");
  testDom.window.document.body.appendChild(host);
  const root = createRoot(host);
  const row = (key: string) =>
    [...host.querySelectorAll<HTMLElement>('[data-testid="usage-model-view-row"]')].find(
      (element) => element.getAttribute("data-model") === key,
    );
  try {
    await act(async () => root.render(createElement(Harness)));
    const select = row(sourceKey)?.querySelector<HTMLButtonElement>('[data-testid="usage-model-view-map"]');
    assert.ok(select, "the slash-bearing source row has its own Map-to select");
    await chooseRadixOption(select, "dest");
    assert.deepEqual(latest.exactMappings, [{ source, target }]);
    const applied = applyUsageModelView(value, latest, catalog);
    const totals = new Map(applied.snapshot.models.map((entry) => [`${entry.providerId}/${entry.modelId}`, entry.totalTokens]));
    assert.equal(totals.get("p2/same-model"), 900, "the other provider's row is unchanged");
    assert.equal(totals.get("p2/dest"), 110, "only the literal slash-bearing source row moved");
    const daily = new Map(applied.snapshot.dailyModelUsage[0]!.models.map((entry) => [`${entry.providerId}/${entry.modelId}`, entry.totalTokens]));
    assert.equal(daily.get("p2/same-model"), 900);
    assert.equal(daily.get("p2/dest"), 110);

    const undo = row(sourceKey)?.querySelector<HTMLButtonElement>('[data-testid="usage-model-view-undo"]');
    assert.ok(undo, "the mapped row offers Undo");
    await act(async () => undo.click());
    assert.deepEqual(latest.exactMappings, []);
    const restored = applyUsageModelView(value, latest, catalog);
    assert.deepEqual(restored.snapshot.models.map((entry) => [entry.providerId, entry.modelId, entry.totalTokens]), [
      ["p1", "p2/same-model", 100],
      ["p2", "same-model", 900],
      ["p2", "dest", 10],
    ]);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

test("a real Map-to change on an unknown-provider row never moves a known-provider row", async () => {
  const value = snapshot({
    dailyModelUsage: [{ date: "2026-11-01", models: [
      { modelId: "same-model", totalTokens: 100 },
      { modelId: "same-model", providerId: "p1", totalTokens: 900 },
      { modelId: "dest", providerId: "p1", totalTokens: 10 },
    ] }],
    models: [model("same-model", undefined, 100), model("same-model", "p1", 900), model("dest", "p1", 10)],
  });
  const catalog: UsageCatalogModel[] = [{ providerId: "p1", modelId: "dest" }];
  const source = { providerId: null, modelId: "same-model" } as const;
  const sourceKey = usageModelIdentityKey(source);
  const target = { providerId: "p1", modelId: "dest" } as const;
  let latest = EMPTY_USAGE_MODEL_VIEW;
  function Harness() {
    const [view, setView] = useState(EMPTY_USAGE_MODEL_VIEW);
    latest = view;
    const result = applyUsageModelView(value, view, catalog);
    return createElement(UsageModelViewControls, { view, result, rawSnapshot: value, catalog, onChange: setView });
  }
  const host = testDom.window.document.createElement("div");
  testDom.window.document.body.appendChild(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(createElement(Harness)));
    const row = [...host.querySelectorAll<HTMLElement>('[data-testid="usage-model-view-row"]')].find(
      (element) => element.getAttribute("data-model") === sourceKey,
    );
    assert.ok(row, "the unknown-provider row has its own identity key");
    assert.match(row.textContent ?? "", /same-model \(unknown provider\)/u);
    const select = row.querySelector<HTMLButtonElement>('[data-testid="usage-model-view-map"]');
    assert.ok(select);
    await chooseRadixOption(select, "dest");
    assert.deepEqual(latest.exactMappings, [{ source, target }]);
    const applied = applyUsageModelView(value, latest, catalog);
    const totals = new Map(applied.snapshot.models.map((entry) => [`${entry.providerId ?? "unknown"}/${entry.modelId}`, entry.totalTokens]));
    assert.equal(totals.get("p1/same-model"), 900, "the known p1 row did not move");
    assert.equal(totals.get("p1/dest"), 110, "only the unknown row moved under dest");
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

test("the cost section renders two rows for two providers serving the same model name", () => {
  const value = snapshot({
    models: [model("same-model", "p1", 100), model("same-model", "p2", 900)],
  });
  value.summary.costUsd = 0.02;
  value.summary.unpricedTokens = 0;
  const html = renderToStaticMarkup(
    createElement(OrvletIntlProvider, null, createElement(AppUsageCostSection, { snapshot: value })),
  );
  assert.match(html, /same-model \(p1\)/u);
  assert.match(html, /same-model \(p2\)/u);
  assert.equal((html.match(/same-model \(p[12]\)/gu) ?? []).length, 2, "each provider-qualified row has one label");
});

test("an older agent's daily row without a provider is visible as unattributed tokens, not a series", () => {
  const value = snapshot({
    dailyModelUsage: [{ date: "2026-11-01", models: [{ modelId: "solo", totalTokens: 100 }] }],
    models: [model("solo", "p1", 100)],
  });
  const view = buildAppUsageDailyModelChartViewModel({ intl, locale: "en-US", snapshot: value });
  assert.equal(view.unknownProviderDailyTokens, 100);
  assert.equal(view.chartData[0]![view.modelKeys[0]!.key], 0, "the unknown daily row is not assigned to p1");
  const html = renderToStaticMarkup(
    createElement(OrvletIntlProvider, null, createElement(AppUsageDailyModelTrendChart, { snapshot: value })),
  );
  assert.match(html, /data-testid="usage-daily-unknown-provider"/u);
  assert.match(html, /without provider identity/u);
});

test("migrated SQLite pairs survive schema, actual Map-to/filter/Undo events and both projections", async () => {
  const db = new DatabaseSync(":memory:");
  const host = testDom.window.document.createElement("div");
  testDom.window.document.body.appendChild(host);
  const root = createRoot(host);
  try {
    runSqliteSessionMigrations(db, ":memory:");
    db.prepare(`insert into session (id, project_id, slug, directory, title, version, time_created, time_updated)
      values ('s1', 'project', 's1', '/synthetic/usage', 'fixture', '1', 1, 1)`).run();
    const now = Date.now();
    for (const [providerId, tokens] of [["p1", 100], ["p2", 900]] as const) {
      await recordModelUsage(db, { id: providerId, logicalRequestId: providerId, sessionID: "s1" as never,
        querySource: "main_turn", providerId, modelId: "same-model", status: "completed", startedAt: now,
        inputTokens: tokens, outputTokens: 0 });
    }
    const since = now - 7 * 86_400_000;
    const value = appUsageSnapshotSchema.parse(buildAppUsageSnapshot(
      await queryAppUsage(db, { since, until: now, tzOffsetMs: 0 }),
      { since, until: now, range: "7d", timeZone: "UTC", tzOffsetMs: 0, generatedAt: now },
    ));
    const catalog = [{ providerId: "p1", modelId: "same-model", price: { inputPerMillion: 2 } },
      { providerId: "p2", modelId: "same-model", price: { inputPerMillion: 20 } }];
    let latest: UsageModelView = EMPTY_USAGE_MODEL_VIEW;
    function Harness() {
      const [view, setView] = useState(EMPTY_USAGE_MODEL_VIEW);
      latest = usageModelViewSchema.parse(view);
      const result = applyUsageModelView(value, latest, catalog);
      return createElement(OrvletIntlProvider, null,
        createElement(UsageModelViewControls, { view: latest, result, rawSnapshot: value, catalog, onChange: setView }),
        createElement(AppUsageCostSection, { snapshot: result.snapshot }));
    }
    const row = (provider: string) => host.querySelector<HTMLElement>(`[data-testid="usage-model-view-row"][data-provider="${provider}"]`)!;
    const assertPairs = (pairs: [string | null | undefined, number][]) => {
      const projected = applyUsageModelView(value, latest, catalog).snapshot;
      const sorted = (rows: { providerId?: string | null; totalTokens: number }[]) => rows.map((entry) => [entry.providerId, entry.totalTokens]).sort();
      assert.deepEqual(sorted(projected.models), [...pairs].sort());
      assert.deepEqual(sorted(projected.dailyModelUsage.at(-1)!.models), [...pairs].sort());
      return projected;
    };
    await act(async () => root.render(createElement(Harness)));
    assertPairs([["p1", 100], ["p2", 900]]);
    assert.deepEqual([...host.querySelectorAll("[data-usage-cost-model]")].map((row) => [JSON.parse(row.getAttribute("data-usage-cost-model")!), Number(row.getAttribute("data-total-tokens"))]), [ [["p2", "same-model"], 900], [["p1", "same-model"], 100] ]);
    assert.match(host.textContent!, /same-model \(p1\)/u);
    assert.match(host.textContent!, /same-model \(p2\)/u);
    const select = row("p2").querySelector<HTMLButtonElement>('[data-testid="usage-model-view-map"]')!;
    assert.equal(select.getAttribute("aria-label"), "Map same-model (p2) to");
    await chooseRadixOption(select, "same-model (p1)");
    const mapped = assertPairs([["p1", 1000]]);
    assert.equal(mapped.summary.totalTokens, 1000);
    assert.equal(mapped.models[0]!.costUsd, 0.0018, "p2's 900 input tokens use the explicit p1 target's rate");
    await act(async () => row("p2").querySelector<HTMLButtonElement>('[data-testid="usage-model-view-undo"]')!.click());
    assertPairs([["p1", 100], ["p2", 900]]);
    await chooseRadixOption(host.querySelector<HTMLButtonElement>('[data-testid="usage-model-view-mode"]')!, "Hide the listed models");
    // Use the native setter so React receives the real input transition, then commit on blur.
    await act(async () => {
      const input = host.querySelector<HTMLTextAreaElement>("textarea")!;
      const setter = Object.getOwnPropertyDescriptor(testDom.window.HTMLTextAreaElement.prototype, "value")!.set!;
      setter.call(input, "p2/same-model");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => host.querySelector("textarea")!.dispatchEvent(new Event("focusout", { bubbles: true })));
    assert.deepEqual(latest.filter.entries, ["p2/same-model"]);
    assertPairs([["p1", 100]]);
    assert.equal(applyUsageModelView(value, latest, catalog).snapshot.summary.totalTokens, 100);
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="usage-model-view-reset"]')!.click());
    assertPairs([["p1", 100], ["p2", 900]]);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    db.close();
  }
});

test("Undo of an inherited wildcard restores only the selected provider and keeps legacy settings", async () => {
  const value = snapshot({
    models: [model("same-model", "p1", 100), model("same-model", "p2", 900), model("dest", "p3", 10)],
    dailyModelUsage: [{ date: "2026-11-01", models: [
      { modelId: "same-model", providerId: "p1", totalTokens: 100 },
      { modelId: "same-model", providerId: "p2", totalTokens: 900 },
      { modelId: "dest", providerId: "p3", totalTokens: 10 },
    ] }],
  });
  const saved = usageModelViewSchema.parse({ map: { "same-model": "dest" } });
  let latest = saved;
  function Harness() {
    const [view, setView] = useState(saved);
    latest = view;
    return createElement(UsageModelViewControls, { view, result: applyUsageModelView(value, view), rawSnapshot: value, catalog: [], onChange: setView });
  }
  const host = testDom.window.document.createElement("div");
  testDom.window.document.body.appendChild(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(createElement(Harness)));
    const row = host.querySelector('[data-testid="usage-model-view-row"][data-provider="p1"]')!;
    const undo = row.querySelector<HTMLButtonElement>('[data-testid="usage-model-view-undo"]')!;
    assert.equal(undo.getAttribute("aria-label"), "Undo mapping of same-model (p1)");
    await act(async () => undo.click());
    assert.deepEqual(latest.map, saved.map, "the wildcard remains saved for p2");
    assert.deepEqual(latest.exactMappings, [{ source: { providerId: "p1", modelId: "same-model" }, target: { providerId: "p1", modelId: "same-model" } }]);
    const projected = applyUsageModelView(value, latest).snapshot;
    assert.deepEqual(projected.models.map((entry) => [entry.providerId, entry.modelId, entry.totalTokens]), [["p3", "dest", 910], ["p1", "same-model", 100]]);
    assert.deepEqual(projected.dailyModelUsage[0]!.models.map((entry) => [entry.providerId, entry.modelId, entry.totalTokens]), [["p1", "same-model", 100], ["p3", "dest", 910]]);
    assert.ok(row.querySelector('[data-testid="usage-model-view-map"]'), "p1 can choose a new exact target after Undo");
    assert.ok(host.querySelector('[data-testid="usage-model-view-row"][data-provider="p2"] [data-testid="usage-model-view-undo"]'), "p2 retains its inherited mapping");
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

test("ambiguous saved targets stay visible for correction and unusable absolute paths are never options", async () => {
  const value = snapshot({ models: [model("source", "p0", 100)] });
  const saved = usageModelViewSchema.parse({ map: { source: "duplicate" } });
  const catalog: UsageCatalogModel[] = [
    { providerId: "p1", modelId: "duplicate", price: { inputPerMillion: 2 } },
    { providerId: "p2", modelId: "duplicate", price: { inputPerMillion: 200 } },
    { providerId: "p1", modelId: "/absolute/local/model" },
  ];
  for (const ordered of [catalog, [...catalog].reverse()]) {
    const result = applyUsageModelView(value, saved, ordered);
    assert.equal(result.snapshot, value, "neither catalog order silently re-pins the target");
    const html = renderToStaticMarkup(createElement(UsageModelViewControls, { view: saved, result, rawSnapshot: value, catalog: ordered, onChange: () => {} }));
    assert.match(html, /usage-model-view-invalid-mappings/u);
    assert.match(html, /matches 2 providers/u);
    assert.match(html, /choose provider\/model/u);
    assert.doesNotMatch(html, /absolute\/local/u);
    assert.deepEqual(saved.map, { source: "duplicate" });
  }
});

for (const count of [199, 200]) {
  for (const action of ["map", "undo", "replace"] as const) {
    test(`${action} at ${count} exact mappings emits only persistable settings`, async () => {
      const source = { providerId: "p1", modelId: "source" };
      const target = { providerId: "p2", modelId: "dest" };
      const exactMappings = Array.from({ length: count }, (_, i) => ({
        source: { providerId: "old", modelId: `old-${i}` }, target,
      }));
      if (action === "replace") exactMappings[0] = { source, target: source };
      const saved = usageModelViewSchema.parse({ exactMappings, map: action === "undo" ? { source: "dest" } : {} });
      const value = snapshot({ models: [model("source", "p1", 100), model("dest", "p2", 900)] });
      let latest = saved;
      let emissions = 0;
      function Harness() {
        const [view, setView] = useState(saved);
        return createElement(UsageModelViewControls, {
          view, result: applyUsageModelView(value, view), rawSnapshot: value, catalog: [],
          onChange: (next) => { emissions++; latest = next; setView(next); },
        });
      }
      const host = testDom.window.document.createElement("div");
      testDom.window.document.body.appendChild(host);
      const root = createRoot(host);
      try {
        await act(async () => root.render(createElement(Harness)));
        const row = host.querySelector('[data-testid="usage-model-view-row"][data-provider="p1"]')!;
        if (action === "undo") {
          await act(async () => row.querySelector<HTMLButtonElement>('[data-testid="usage-model-view-undo"]')!.click());
        } else {
          const select = row.querySelector<HTMLButtonElement>('[data-testid="usage-model-view-map"]')!;
          await chooseRadixOption(select, "dest");
        }
        const blocked = count === 200 && action !== "replace";
        assert.equal(emissions, blocked ? 0 : 1);
        assert.ok(usageModelViewSchema.safeParse(latest).success);
        assert.equal(latest.exactMappings.length, blocked || action === "replace" ? count : count + 1);
        assert.deepEqual(latest.map, saved.map);
        if (blocked) {
          assert.deepEqual(latest, saved, "capacity never truncates or removes another identity");
          assert.match(host.querySelector('[data-testid="usage-model-view-capacity"]')!.textContent!, /200.*Remove.*mapping/);
        }
      } finally {
        await act(async () => root.unmount());
        host.remove();
      }
    });
  }
}
