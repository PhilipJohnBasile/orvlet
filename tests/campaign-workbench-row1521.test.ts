// Row 1521 (specs/campaign-workbench.md): campaign_report and campaign_change_file through the real
// tool handlers on export fixtures in the formats of three platforms (tests/fixtures/campaign-workbench):
// a Google Ads report with title lines, a Total row, "--" cells and Impr./Conv. headers; a Meta export
// with "Amount spent (USD)"; and a UTF-16 Microsoft Advertising TSV in EUR with slash dates and decimal
// commas. Every expected figure below was computed by hand from those rows.
// Run: pnpm exec tsx --test tests/campaign-workbench-row1521.test.ts
import assert from "node:assert/strict";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { NodeFileSystemAdapter } from "../apps/orvlet-cli/packages/adapters/src/fs/index.ts";
import { campaignChangeFileToolEntry, campaignReportToolEntry } from "../apps/orvlet-cli/packages/core/src/tool/handlers/campaign-workbench.ts";
import { readExportDate, readExportNumber } from "../apps/orvlet-cli/packages/core/src/tool/campaign/export-import.ts";
import { parseDelimited } from "../apps/orvlet-cli/packages/core/src/tool/tabular/delimited.ts";
import type { ToolExecutionContext } from "../apps/orvlet-cli/packages/core/src/tool/types.ts";
import type { CampaignChangeFileOutput, CampaignGroup, CampaignReportOutput } from "../apps/orvlet-cli/packages/contracts/src/tools/campaign-workbench.ts";

const FIXTURES = new URL("./fixtures/campaign-workbench/", import.meta.url);

async function workspace(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "orvlet-row1521-"));
  await cp(FIXTURES, join(root, "exports"), { recursive: true });
  return root;
}

function contextFor(root: string): ToolExecutionContext {
  return {
    toolCallId: `call_${Math.random().toString(36).slice(2)}`,
    traceId: "trace" as never,
    abortSignal: new AbortController().signal,
    fileSystemPort: new NodeFileSystemAdapter(),
    readFileState: new Map(),
    workingDirectory: root,
    workspaceRoot: root,
    sessionId: "session" as never,
  };
}

async function report(root: string, input: Record<string, unknown>): Promise<CampaignReportOutput> {
  const output = await campaignReportToolEntry.handler(input, contextFor(root));
  assert.ok(output && typeof output === "object" && !("result" in output && (output as { result: unknown }).result === false), JSON.stringify(output));
  return output as CampaignReportOutput;
}

function group(output: CampaignReportOutput, key: string): CampaignGroup {
  const found = output.groups.find((entry) => entry.key === key);
  assert.ok(found, `group ${key} in ${output.groups.map((entry) => entry.key).join(", ")}`);
  return found;
}

test("row 1521: parsing primitives keep missing cells missing and never guess slash dates", () => {
  assert.deepEqual(readExportNumber("--"), { value: null });
  assert.deepEqual(readExportNumber(""), { value: null });
  assert.deepEqual(readExportNumber("1,234.50"), { value: 1234.5 });
  assert.deepEqual(readExportNumber("$48.00"), { value: 48 });
  assert.deepEqual(readExportNumber("25,50"), { value: 25.5 });
  assert.deepEqual(readExportNumber("1.234,56"), { value: 1234.56 });
  assert.deepEqual(readExportNumber("12.5%"), { value: 12.5 });
  assert.ok("error" in readExportNumber("n/a"));
  assert.deepEqual(readExportDate("2026-10-03", undefined), { date: "2026-10-03" });
  assert.ok("error" in readExportDate("10/03/2026", undefined), "an ambiguous slash date is refused");
  assert.deepEqual(readExportDate("10/03/2026", "mdy"), { date: "2026-10-03" });
  assert.deepEqual(readExportDate("10/03/2026", "dmy"), { date: "2026-03-10" });
  assert.deepEqual(readExportDate("25/10/2026", undefined), { date: "2026-10-25" }, "only one order is possible");
  assert.deepEqual(readExportDate("Oct 3, 2026", undefined), { date: "2026-10-03" });
  const rows = parseDelimited('a,b\n"x\ny",2\n3,"he said ""hi"""\n');
  assert.deepEqual(rows.map((row) => row.line), [1, 2, 4], "a quoted line break keeps the next row's line number");
  assert.deepEqual(rows[2]!.cells, ["3", 'he said "hi"']);
});

test("row 1521: Google Ads export — per-campaign figures, row attribution, summary and missing cells", async (t) => {
  const root = await workspace();
  t.after(() => rm(root, { recursive: true, force: true }));
  const output = await report(root, { file_paths: ["exports/google-ads-oct.csv"] });
  const source = output.sources[0]!;
  assert.equal(source.headerLine, 3, "the two title lines above the header are skipped");
  assert.equal(source.rowsRead, 7);
  assert.equal(source.rowsUsed, 6);
  assert.equal(source.rowsSkipped, 1);
  assert.match(source.sha256, /^[0-9a-f]{64}$/u);
  assert.deepEqual(source.dateRange, { from: "2026-10-01", to: "2026-10-02" });
  assert.deepEqual(output.skipped, [{ file: "exports/google-ads-oct.csv", line: 10, reason: "summary row (Total)" }]);
  assert.deepEqual(output.groups.map((entry) => entry.key), ["Generic Shoes", "Brand Search", "Display Remarketing"], "sorted by cost");

  const brand = group(output, "Brand Search");
  assert.equal(brand.impressions, 3100);
  assert.equal(brand.clicks, 224);
  assert.equal(brand.conversions, 11, "the -- cell is not counted as 0 and not as a conversion");
  assert.equal(brand.ctr, 0.0723);
  assert.equal(brand.conversionRate, 0.0491);
  assert.deepEqual(brand.money, [{ currency: "USD", cost: 122, value: 990, cpc: 0.54, cpa: 11.09, roas: 8.11 }]);
  assert.deepEqual(brand.rows.map((row) => row.line), [4, 5, 6]);
  assert.ok(brand.notes.some((note) => /conversions: 1 of 3 rows have no figure/u.test(note)), brand.notes.join(" | "));

  const generic = group(output, "Generic Shoes");
  assert.deepEqual([generic.impressions, generic.clicks, generic.conversions, generic.ctr, generic.conversionRate], [9000, 270, 3, 0.03, 0.0111]);
  assert.deepEqual(generic.money, [{ currency: "USD", cost: 405, value: 240, cpc: 1.5, cpa: 135, roas: 0.59 }]);
  assert.deepEqual(generic.rows.map((row) => row.line), [7, 8]);

  const display = group(output, "Display Remarketing");
  assert.equal(display.money[0]!.cpa, null, "CPA over 0 conversions is null");
  assert.ok(display.notes.includes("CPA (USD): the denominator is 0"));
  assert.equal(display.money[0]!.roas, 0);
  assert.ok(output.observations.some((entry) => entry.text === "Display Remarketing spent 90 USD with 0 conversions." && entry.rows[0]!.line === 9));
  assert.ok(output.observations.some((entry) => entry.text === "Highest ROAS: Brand Search (8.11)."));
  assert.ok(output.observations.some((entry) => entry.text === "Highest CPA: Generic Shoes (135 USD)."));

  assert.equal(output.totals.impressions, 32100);
  assert.equal(output.totals.clicks, 554);
  assert.equal(output.totals.conversions, 14);
  assert.deepEqual(output.totals.money.map((money) => [money.currency, money.cost, money.value]), [["USD", 617, 1230]], "the totals equal the export's own Total row");
  assert.ok(output.attributionLimits.some((text) => /attribution model and window/u.test(text)));

  const text = campaignReportToolEntry.formatModelContent!(output);
  assert.match(text, /<untrusted-web-content tool="campaign_report">/u);
  assert.match(text, /rows: exports\/google-ads-oct\.csv lines 4, 5, 6/u);
  assert.match(text, /Attribution limits:/u);

  const byGroup = await report(root, { file_paths: ["exports/google-ads-oct.csv"], group_by: "ad_group", date_from: "2026-10-02", date_to: "2026-10-02" });
  assert.deepEqual(byGroup.groups.map((entry) => [entry.key, entry.rows.map((row) => row.line)]), [
    ["Generic Shoes › Running", [8]],
    ["Brand Search › Brand exact", [5]],
  ]);
});

test("row 1521: three platforms together — currencies are reported apart, never converted", async (t) => {
  const root = await workspace();
  t.after(() => rm(root, { recursive: true, force: true }));
  const refused = await campaignReportToolEntry.handler({ file_paths: ["exports/meta-ads-oct.csv", "exports/microsoft-ads-de.tsv"] }, contextFor(root));
  assert.deepEqual(refused && typeof refused === "object" && "result" in refused ? (refused as { result: unknown }).result : true, true, "ambiguous dates skip rows, they do not fail the call");
  const ambiguous = refused as CampaignReportOutput;
  assert.equal(ambiguous.skipped.filter((entry) => /ambiguous/u.test(entry.reason)).length, 2);

  const output = await report(root, { file_paths: ["exports/meta-ads-oct.csv", "exports/microsoft-ads-de.tsv"], date_format: "mdy" });
  const tsv = output.sources[1]!;
  assert.deepEqual(tsv.dateRange, { from: "2026-10-03", to: "2026-10-04" }, "the UTF-16 TSV is read with its slash dates");
  const fall = group(output, "Fall Sale");
  assert.equal(fall.impressions, 39000);
  assert.equal(fall.clicks, 600);
  assert.equal(fall.conversions, 19);
  assert.deepEqual(fall.money, [
    { currency: "EUR", cost: 55.5, value: null, cpc: 0.46, cpa: 18.5, roas: null },
    { currency: "USD", cost: 360, value: 1120, cpc: 0.75, cpa: 22.5, roas: 3.11 },
  ]);
  assert.ok(fall.notes.some((note) => /2 currencies/u.test(note)));
  assert.deepEqual(fall.rows, [
    { file: "exports/meta-ads-oct.csv", line: 2 },
    { file: "exports/meta-ads-oct.csv", line: 3 },
    { file: "exports/meta-ads-oct.csv", line: 4 },
    { file: "exports/microsoft-ads-de.tsv", line: 2 },
    { file: "exports/microsoft-ads-de.tsv", line: 3 },
  ]);
  assert.equal(output.sources[0]!.columns.cost, "Amount spent (USD)");
});

test("row 1521: creative variants are checked against the platform limits", async (t) => {
  const root = await workspace();
  t.after(() => rm(root, { recursive: true, force: true }));
  const output = await report(root, {
    file_paths: ["exports/google-ads-oct.csv"],
    variants: [
      { id: "ok", platform: "google_rsa", headlines: ["Running shoes on sale", "Free returns", "Shop new arrivals"], descriptions: ["Cushioned running shoes for every distance.", "Order today and get free returns for 60 days."], final_url: "https://shop.example/running" },
      { id: "bad", platform: "google_rsa", headlines: ["The most comfortable running shoes ever made", "BUY NOW", "buy now"], descriptions: ["Only one description."], final_url: "http://shop.example" },
    ],
  });
  const [ok, bad] = output.variants;
  assert.equal(ok!.ok, true, ok!.issues.join(" | "));
  assert.equal(bad!.ok, false);
  const issues = bad!.issues.join(" | ");
  assert.match(issues, /Headline 1 has 44 characters; the limit is 30/u);
  assert.match(issues, /1 descriptions; 2–4 are allowed/u);
  assert.match(issues, /all capitals/u);
  assert.match(issues, /Headline 3 repeats headline 2/u);
  assert.match(issues, /https:\/\//u);
});

test("row 1521: the change file refuses anything not in the exports and writes exactly the reviewed changes", async (t) => {
  const root = await workspace();
  t.after(() => rm(root, { recursive: true, force: true }));
  const base = { file_paths: ["exports/google-ads-oct.csv"], account_label: "Acme Shoes (123-456-7890)" };
  const refusal = async (changes: unknown[], output_path = "changes/out.csv") => {
    const result = (await campaignChangeFileToolEntry.handler({ ...base, output_path, changes }, contextFor(root))) as { result?: boolean; message?: string };
    assert.equal(result.result, false, JSON.stringify(result));
    return result.message!;
  };
  assert.match(await refusal([{ action: "set_budget", campaign: "brand search", budget: 60, currency: "USD", reason: "x" }]), /no campaign with exactly this name.*did you mean "Brand Search"/u);
  assert.match(await refusal([{ action: "set_budget", campaign: "Brand Search", budget: 60, currency: "EUR", reason: "x" }]), /in USD, not EUR/u);
  assert.match(await refusal([{ action: "pause", campaign: "Brand Search", ad_group: "Nope", reason: "x" }]), /ad group "Nope" is not in this campaign/u);
  assert.match(
    await refusal([{ action: "add_ad", campaign: "Generic Shoes", ad_group: "Running", headlines: ["A headline that is far too long for search"], descriptions: ["d"], final_url: "https://x.example", reason: "x" }]),
    /No file was written.*limit is 30/u,
  );
  await assert.rejects(readFile(join(root, "changes/out.csv")), "nothing was written by any refusal");
  await writeFile(join(root, "existing.csv"), "keep me\n");
  assert.match(await refusal([{ action: "pause", campaign: "Display Remarketing", reason: "x" }], "existing.csv"), /already exists; nothing was written/u);
  assert.equal(await readFile(join(root, "existing.csv"), "utf8"), "keep me\n");

  const output = (await campaignChangeFileToolEntry.handler(
    {
      ...base,
      output_path: "changes/october.csv",
      changes: [
        { action: "set_budget", campaign: "Brand Search", budget: 65, currency: "USD", reason: "ROAS 8.11, lines 4-6" },
        { action: "pause", campaign: "Display Remarketing", reason: "90 USD, 0 conversions" },
        {
          action: "add_ad",
          campaign: "Generic Shoes",
          ad_group: "Running",
          headlines: ["Running shoes on sale", "Free returns", "Shop new arrivals"],
          descriptions: ["Cushioned running shoes for every distance.", "Order today and get free returns for 60 days."],
          final_url: "https://shop.example/running",
          reason: "CPA 135 USD",
        },
      ],
    },
    contextFor(root),
  )) as CampaignChangeFileOutput;
  assert.equal(output.rows, 3);
  assert.deepEqual(output.changes.map((change) => [change.action, change.previous, change.next]), [
    ["set_budget", "50", "65 USD"],
    ["pause", "Paused", "Paused"],
    ["add_ad", null, "Running shoes on sale | Free returns | Shop new arrivals"],
  ]);
  assert.deepEqual(output.changes[0]!.evidence.map((row) => row.line), [4, 5, 6]);
  const csv = await readFile(join(root, "changes/october.csv"), "utf8");
  const rows = parseDelimited(csv);
  const header = rows[0]!.cells;
  assert.deepEqual(header.slice(0, 9), ["Account", "Action", "Campaign", "Ad group", "Campaign status", "Ad group status", "Budget", "Currency", "Previous value"]);
  assert.ok(header.includes("Headline 15") && header.includes("Description 4") && header.includes("Final URL"));
  const cell = (row: number, column: string) => rows[row]!.cells[header.indexOf(column)];
  assert.equal(rows.length, 4);
  assert.equal(cell(1, "Budget"), "65");
  assert.equal(cell(1, "Previous value"), "50");
  assert.equal(cell(1, "Account"), "Acme Shoes (123-456-7890)");
  assert.equal(cell(2, "Campaign status"), "Paused");
  assert.equal(cell(3, "Headline 2"), "Free returns");
  assert.equal(cell(3, "Description 2"), "Order today and get free returns for 60 days.");
  assert.equal(cell(3, "Final URL"), "https://shop.example/running");
  const text = campaignChangeFileToolEntry.formatModelContent!(output);
  assert.match(text, /Nothing was uploaded, published or changed in any ad account/u);
  assert.equal(campaignChangeFileToolEntry.permission?.alwaysAsk, true);
  assert.deepEqual(campaignChangeFileToolEntry.permission?.askOptions, { allowAlways: false });
});
