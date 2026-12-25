// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/analytics-command.row1482.test.ts
// `orvlet analytics` (specs/local-semantic-analytics.md): the BUILT CLI in an isolated HOME over
// synthetic CSV, Parquet and SQLite files, with a scripted loopback model for `ask`.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { copyFile, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { CLI_BUNDLE, REPO_ROOT, createIsolatedHome, runCli, startFakeModel } from "./headless-harness.ts";

const FX = join(REPO_ROOT, "tests/fixtures/rescope/analytics");

test("analytics: sources, versioned model, validated joins and filters, dashboards, access", { skip: !existsSync(CLI_BUNDLE) }, async () => {
  const proposals = [
    { metrics: ["revenue"], dimensions: ["galaxy"], filters: [] },
    { metrics: ["revenue", "units"], dimensions: ["category"], filters: [{ dimension: "order_month", op: "in", value: ["2026-07", "2026-08"] }], sort: { by: "revenue", direction: "desc" } },
  ];
  const model = await startFakeModel(() => ({ text: JSON.stringify(proposals.shift() ?? {}) }), { respondToAll: true });
  const home = await createIsolatedHome(model.port, { supportsJsonSchemaOutput: true });
  const w = home.workspace;
  const run = async (...args: string[]) => {
    const r = await runCli(["analytics", ...args], { env: home.env, cwd: w, timeoutMs: 120_000 });
    return { ...r, json: () => JSON.parse(r.stdout) };
  };
  const write = async (name: string, value: unknown) => {
    await writeFile(join(w, name), JSON.stringify(value));
    return join(w, name);
  };
  try {
    for (const f of ["orders.csv", "crm.sqlite", "products.parquet", "model.json"]) await copyFile(join(FX, f), join(w, f));
    const crmBefore = await readFile(join(w, "crm.sqlite"));
    const orders = (await run("source", "add", "orders", "orders.csv", "--json")).json();
    assert.deepEqual(orders.tables[0].columns.map((c: { type: string }) => c.type), ["integer", "integer", "text", "date", "integer", "real"]);
    assert.equal((await run("source", "add", "crm", "crm.sqlite")).code, 0);
    const parquet = (await run("source", "add", "products", "products.parquet", "--json")).json();
    assert.equal(parquet.tables[0].rows, 3);

    const baseModel = JSON.parse(await readFile(join(w, "model.json"), "utf8"));
    const bad = await run("model", "set", await write("bad.json", {
      ...baseModel,
      tables: [...baseModel.tables, { name: "contacts", source: "crm", table: "contacts" }],
      joins: [...baseModel.joins, { from: "customers.id", to: "contacts.customer_id", relationship: "many_to_one" }],
    }));
    assert.equal(bad.code, 1);
    assert.match(bad.stderr, /contacts\.customer_id is not unique \(1 duplicated keys\)/u);
    const badType = await run("model", "set", await write("bad-type.json", { ...baseModel, metrics: [...baseModel.metrics, { name: "bad_sum", table: "customers", agg: "sum", column: "name" }] }));
    assert.equal(badType.code, 1);
    assert.match(badType.stderr, /sum needs a numeric column; customers\.name is text/u);
    assert.doesNotMatch(badType.stderr, /Usage:/u);
    const v1 = (await run("model", "set", "model.json", "--json")).json();
    assert.equal(v1.version, 1);
    assert.match(v1.warnings.join(), /1 of 8 orders rows have no match/u);

    const byRegion = await write("by_region.json", { name: "by_region", metrics: ["revenue", "order_count", "bulk_share"], dimensions: ["region"], sort: { by: "revenue", direction: "desc" } });
    const r1 = (await run("analysis", "run", byRegion, "--json")).json();
    const table = Object.fromEntries(r1.rows.map((r: { region: string | null; revenue: number }) => [r.region ?? "(none)", r.revenue]));
    assert.deepEqual(table, { North: 545, South: 314, West: 75, "(none)": 90 });
    assert.ok(Math.abs(r1.rows[0].bulk_share - 270 / 545) < 1e-12);
    assert.deepEqual(r1.lineage.map((l: { source: string; table: string }) => `${l.source}/${l.table}`), ["orders/data", "crm/customers", "crm/regions"]);
    assert.ok(r1.lineage.every((l: { sha256: string; status: string }) => /^[0-9a-f]{64}$/u.test(l.sha256) && l.status === "ok"));
    assert.match(r1.sql, /\?/u, "values are bound, not inlined");

    const fanOut = await run("analysis", "run", await write("fan.json", { metrics: ["customer_count"], dimensions: ["order_month"] }));
    assert.equal(fanOut.code, 1);
    assert.match(fanOut.stderr, /would fan out/u);
    const badFilter = await run("analysis", "run", await write("bf.json", { metrics: ["revenue"], dimensions: [], filters: [{ dimension: "order_date", op: ">=", value: "July 2026" }] }));
    assert.match(badFilter.stderr, /not a YYYY-MM-DD date/u);
    const between = (await run("analysis", "run", await write("bt.json", { metrics: ["revenue"], dimensions: ["category"], filters: [{ dimension: "order_date", op: "between", value: ["2026-08-01", "2026-09-30"] }] }), "--json")).json();
    assert.deepEqual(Object.fromEntries(between.rows.map((r: { category: string; revenue: number }) => [r.category, r.revenue])), { Hardware: 274, Software: 225 });

    assert.equal((await run("analysis", "save", byRegion)).code, 0);
    assert.equal((await run("analysis", "save", await write("by_month.json", { name: "by_month", metrics: ["revenue", "units"], dimensions: ["order_month"] }))).code, 0);
    assert.equal((await run("dashboard", "save", "sales", "--analysis", "by_region", "--analysis", "by_month")).code, 0);
    const html = join(w, "sales.html");
    assert.equal((await run("dashboard", "render", "sales", "--out", html)).code, 0);
    const page = await readFile(html, "utf8");
    assert.ok(!/<script|https?:\/\//u.test(page), "self-contained");
    assert.ok(page.includes("Semantic model version 1") && page.includes("2026-07") && page.includes("525"));
    assert.ok(page.includes(r1.lineage[0].sha256), "lineage footer names the source hash");

    // A source change is re-read and reported on refresh.
    const before = (await readFile(join(w, "orders.csv"), "utf8"));
    await writeFile(join(w, "orders.csv"), `${before}9,104,S-2,2026-09-25,4,100.0\n`);
    const refreshed = (await run("dashboard", "refresh", "sales", "--out", html, "--json")).json();
    assert.equal(refreshed.changes.length, 1);
    assert.match(refreshed.changes[0], /^orders: [0-9a-f]{64} -> [0-9a-f]{64}$/u);
    const month = refreshed.results.find((r: { name: string }) => r.name === "by_month").rows.find((r: { order_month: string }) => r.order_month === "2026-09");
    assert.equal(month.revenue, 340);
    assert.match(await readFile(html, "utf8"), /Changed since the last refresh: orders/u);
    assert.equal((await run("source", "list", "--json")).json().find((s: { name: string }) => s.name === "orders").status, "changed");

    // Revoked or missing sources refuse the refresh by name.
    assert.equal((await run("source", "revoke", "crm")).code, 0);
    const revoked = await run("dashboard", "refresh", "sales", "--out", html);
    assert.equal(revoked.code, 3);
    assert.match(revoked.stderr, /Access to source crm was revoked/u);
    assert.equal((await run("analysis", "run", "by_month")).code, 0, "an analysis that does not read crm still runs");
    assert.equal((await run("source", "allow", "crm")).code, 0);
    await rm(join(w, "products.parquet"));
    const missing = await run("analysis", "run", await write("cat.json", { metrics: ["revenue"], dimensions: ["category"] }));
    assert.equal(missing.code, 3);
    assert.match(missing.stderr, /Source products is missing/u);
    await copyFile(join(FX, "products.parquet"), join(w, "products.parquet"));

    // Model versions keep history.
    const v2 = (await run("model", "set", await write("v2.json", { ...baseModel, metrics: [...baseModel.metrics, { name: "avg_order", table: "orders", agg: "avg", column: "amount" }] }), "--json")).json();
    assert.equal(v2.version, 2);
    assert.deepEqual(v2.changes, ["added metric avg_order"]);
    assert.equal((await run("model", "history", "--json")).json().length, 2);
    assert.ok(!(await run("model", "show", "--version", "1", "--json")).json().model.metrics.some((m: { name: string }) => m.name === "avg_order"));

    // A model's proposal runs only when it validates.
    const n = model.requests.length;
    const invalid = await run("ask", "Revenue by galaxy?", "--model", "fixture/fixture-model");
    assert.equal(invalid.code, 3);
    assert.match(invalid.stdout, /There is no dimension galaxy/u);
    const valid = (await run("ask", "Revenue and units by category for July and August", "--model", "fixture/fixture-model", "--save", "jul_aug", "--json")).json();
    assert.equal(model.requests.length - n, 2);
    assert.deepEqual(Object.fromEntries(valid.result.rows.map((r: { category: string; revenue: number }) => [r.category, r.revenue])), { Hardware: 459, Software: 325 });
    const sent = JSON.stringify(model.requests.at(-1));
    assert.ok(!sent.includes("Ada Supply") && !sent.includes("180"), "no rows are sent to the model");
    assert.ok((await run("analysis", "list", "--json")).json().some((a: { name: string }) => a.name === "jul_aug"));
    assert.deepEqual(await readFile(join(w, "crm.sqlite")), crmBefore, "the SQLite source is never written");
  } finally {
    await model.close();
    await home.cleanup();
  }
});
