// ============================================================
// Campaign measurement (specs/campaign-workbench.md, parity row 1521). Pure: imported rows in,
// grouped sums and ratios out, each group listing exactly the export rows it summed. Money is
// never summed across currencies and a ratio over a zero or missing denominator is null with
// its reason.
// ============================================================

import type { CampaignGroup, CampaignReportInput, CampaignRowRef } from "@orvlet/contracts";
import type { CampaignRecord } from "./export-import.js";

export const ATTRIBUTION_LIMITS: readonly string[] = [
  "Conversions and conversion values are the ad platform's own figures under its attribution model and window, which the export does not state.",
  "Orvlet did not check any figure with the platform or another source; it only adds up and divides the rows of the exports listed.",
  "Figures from different exports or platforms are listed side by side and not deduplicated; one conversion can be counted by more than one platform.",
];

type GroupBy = NonNullable<CampaignReportInput["group_by"]>;

function keyOf(record: CampaignRecord, groupBy: GroupBy): string {
  switch (groupBy) {
    case "campaign":
      return record.campaign;
    case "ad_group":
      return `${record.campaign} › ${record.adGroup ?? "(no ad group)"}`;
    case "ad":
      return `${record.campaign} › ${record.adGroup ?? "(no ad group)"} › ${record.ad ?? "(no ad)"}`;
    case "date":
      return record.date ?? "(no date)";
    case "channel":
      return record.channel ?? "(no channel)";
  }
}

function round(value: number, digits = 4): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function sum(records: readonly CampaignRecord[], field: "impressions" | "clicks" | "conversions" | "cost" | "value"): { total: number | null; missing: number } {
  let total = 0;
  let present = 0;
  let missing = 0;
  for (const record of records) {
    const value = record[field];
    if (value === null) missing += 1;
    else {
      total += value;
      present += 1;
    }
  }
  return { total: present > 0 ? round(total, 6) : null, missing };
}

function ratio(numerator: number | null, denominator: number | null, name: string, notes: string[], digits = 4): number | null {
  if (numerator === null) {
    notes.push(`${name}: no figures for the numerator`);
    return null;
  }
  if (denominator === null) {
    notes.push(`${name}: no figures for the denominator`);
    return null;
  }
  if (denominator === 0) {
    notes.push(`${name}: the denominator is 0`);
    return null;
  }
  return round(numerator / denominator, digits);
}

export function buildGroup(key: string, records: readonly CampaignRecord[]): CampaignGroup {
  const notes: string[] = [];
  const impressions = sum(records, "impressions");
  const clicks = sum(records, "clicks");
  const conversions = sum(records, "conversions");
  for (const [label, field] of [
    ["impressions", impressions],
    ["clicks", clicks],
    ["conversions", conversions],
  ] as const) {
    if (field.missing > 0 && field.total !== null) notes.push(`${label}: ${field.missing} of ${records.length} rows have no figure (not counted as 0)`);
  }
  const ctr = ratio(clicks.total, impressions.total, "CTR", notes);
  const conversionRate = ratio(conversions.total, clicks.total, "Conversion rate", notes);
  const byCurrency = new Map<string | null, CampaignRecord[]>();
  for (const record of records) {
    const list = byCurrency.get(record.currency) ?? [];
    list.push(record);
    byCurrency.set(record.currency, list);
  }
  const multiCurrency = byCurrency.size > 1;
  if (multiCurrency) notes.push(`Money is in ${byCurrency.size} currencies and is reported per currency, never converted or added together.`);
  const money = [...byCurrency.entries()]
    .sort(([a], [b]) => String(a).localeCompare(String(b)))
    .map(([currency, list]) => {
      const label = currency ?? "no stated currency";
      const cost = sum(list, "cost");
      const value = sum(list, "value");
      const listClicks = multiCurrency ? sum(list, "clicks").total : clicks.total;
      const listConversions = multiCurrency ? sum(list, "conversions").total : conversions.total;
      if (cost.missing > 0 && cost.total !== null) notes.push(`cost (${label}): ${cost.missing} rows have no figure (not counted as 0)`);
      if (value.missing > 0 && value.total !== null) notes.push(`conversion value (${label}): ${value.missing} rows have no figure (not counted as 0)`);
      return {
        currency,
        cost: cost.total === null ? null : round(cost.total, 2),
        value: value.total === null ? null : round(value.total, 2),
        cpc: ratio(cost.total, listClicks, `CPC (${label})`, notes, 2),
        cpa: ratio(cost.total, listConversions, `CPA (${label})`, notes, 2),
        roas: ratio(value.total, cost.total, `ROAS (${label})`, notes, 2),
      };
    });
  return {
    key,
    impressions: impressions.total,
    clicks: clicks.total,
    conversions: conversions.total,
    ctr,
    conversionRate,
    money,
    notes,
    rows: records.map((record) => ({ file: record.file, line: record.line })),
  };
}

export interface CampaignReportComputation {
  groups: CampaignGroup[];
  totals: CampaignGroup;
  observations: Array<{ text: string; rows: CampaignRowRef[] }>;
}

function costOf(group: CampaignGroup): number {
  return group.money.reduce((total, entry) => total + (entry.cost ?? 0), 0);
}

export function computeCampaignReport(records: readonly CampaignRecord[], groupBy: GroupBy): CampaignReportComputation {
  const buckets = new Map<string, CampaignRecord[]>();
  for (const record of records) {
    const key = keyOf(record, groupBy);
    const list = buckets.get(key) ?? [];
    list.push(record);
    buckets.set(key, list);
  }
  const groups = [...buckets.entries()].map(([key, list]) => buildGroup(key, list)).sort((a, b) => costOf(b) - costOf(a) || a.key.localeCompare(b.key));
  const totals = buildGroup("All rows", records);
  const observations: CampaignReportComputation["observations"] = [];
  for (const group of groups) {
    const spent = group.money.filter((entry) => (entry.cost ?? 0) > 0);
    if (spent.length > 0 && group.conversions === 0) {
      observations.push({
        text: `${group.key} spent ${spent.map((entry) => `${entry.cost} ${entry.currency ?? ""}`.trim()).join(" and ")} with 0 conversions.`,
        rows: group.rows,
      });
    }
  }
  const single = groups.filter((group) => group.money.length === 1 && (group.conversions ?? 0) > 0);
  const currencies = new Set(single.map((group) => group.money[0]!.currency));
  if (currencies.size === 1 && single.length >= 2) {
    const currency = [...currencies][0] ?? "";
    const withRoas = single.filter((group) => group.money[0]!.roas !== null).sort((a, b) => b.money[0]!.roas! - a.money[0]!.roas!);
    if (withRoas.length >= 2) {
      const best = withRoas[0]!;
      const worst = withRoas.at(-1)!;
      observations.push({ text: `Highest ROAS: ${best.key} (${best.money[0]!.roas}).`, rows: best.rows });
      observations.push({ text: `Lowest ROAS: ${worst.key} (${worst.money[0]!.roas}).`, rows: worst.rows });
    }
    const withCpa = single.filter((group) => group.money[0]!.cpa !== null).sort((a, b) => a.money[0]!.cpa! - b.money[0]!.cpa!);
    if (withCpa.length >= 2) {
      const best = withCpa[0]!;
      const worst = withCpa.at(-1)!;
      observations.push({ text: `Lowest CPA: ${best.key} (${best.money[0]!.cpa} ${currency}).`.replace(" )", ")"), rows: best.rows });
      observations.push({ text: `Highest CPA: ${worst.key} (${worst.money[0]!.cpa} ${currency}).`.replace(" )", ")"), rows: worst.rows });
    }
  }
  return { groups, totals, observations };
}

/** Rows kept by the report's filters, with reasons for those dropped by a date range. */
export function filterCampaignRecords(
  records: readonly CampaignRecord[],
  filters: Pick<CampaignReportInput, "campaign" | "date_from" | "date_to">,
): { kept: CampaignRecord[]; dropped: Array<{ file: string; line: number; reason: string }> } {
  const kept: CampaignRecord[] = [];
  const dropped: Array<{ file: string; line: number; reason: string }> = [];
  const needle = filters.campaign?.trim().toLowerCase();
  for (const record of records) {
    if (needle && !record.campaign.toLowerCase().includes(needle)) continue;
    if (filters.date_from || filters.date_to) {
      if (!record.date) {
        dropped.push({ file: record.file, line: record.line, reason: "no date, and a date range was asked for" });
        continue;
      }
      if ((filters.date_from && record.date < filters.date_from) || (filters.date_to && record.date > filters.date_to)) continue;
    }
    kept.push(record);
  }
  return { kept, dropped };
}
