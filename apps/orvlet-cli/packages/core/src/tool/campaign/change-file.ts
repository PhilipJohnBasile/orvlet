// ============================================================
// Reviewed campaign change file (specs/campaign-workbench.md, parity row 1521). Pure: the
// imported exports and the requested changes in, either refusals or the CSV text out. Every
// campaign and ad group must exist in the exports; any invalid change refuses the whole file.
// ============================================================

import type { CampaignChange, CampaignChangeFileOutput, CampaignRowRef } from "@orvlet/contracts";
import { csvCell } from "../tabular/delimited.js";
import type { CampaignRecord } from "./export-import.js";
import { checkVariant } from "./variants.js";

const HEADLINE_COLUMNS = Array.from({ length: 15 }, (_, index) => `Headline ${index + 1}`);
const DESCRIPTION_COLUMNS = Array.from({ length: 4 }, (_, index) => `Description ${index + 1}`);
export const CHANGE_FILE_COLUMNS = [
  "Account",
  "Action",
  "Campaign",
  "Ad group",
  "Campaign status",
  "Ad group status",
  "Budget",
  "Currency",
  "Previous value",
  ...HEADLINE_COLUMNS,
  ...DESCRIPTION_COLUMNS,
  "Final URL",
  "Reason",
] as const;

export interface ChangeFileBuild {
  errors: string[];
  csv: string;
  changes: CampaignChangeFileOutput["changes"];
}

function latest(records: readonly CampaignRecord[], pick: (record: CampaignRecord) => string | number | null | undefined): { value: string | null; row?: CampaignRowRef } {
  const sorted = [...records].sort((a, b) => (a.date ?? "").localeCompare(b.date ?? "") || a.line - b.line);
  for (let index = sorted.length - 1; index >= 0; index -= 1) {
    const value = pick(sorted[index]!);
    if (value !== null && value !== undefined && value !== "") return { value: String(value), row: { file: sorted[index]!.file, line: sorted[index]!.line } };
  }
  return { value: null };
}

export function buildChangeFile(records: readonly CampaignRecord[], account: string, changes: readonly CampaignChange[]): ChangeFileBuild {
  const errors: string[] = [];
  const rows: string[][] = [];
  const summaries: CampaignChangeFileOutput["changes"] = [];
  const byCampaign = new Map<string, CampaignRecord[]>();
  for (const record of records) {
    const list = byCampaign.get(record.campaign) ?? [];
    list.push(record);
    byCampaign.set(record.campaign, list);
  }
  changes.forEach((change, index) => {
    const label = `Change ${index + 1} (${change.action} ${JSON.stringify(change.campaign)})`;
    const campaignRows = byCampaign.get(change.campaign);
    if (!campaignRows) {
      const near = [...byCampaign.keys()].filter((name) => name.toLowerCase() === change.campaign.toLowerCase());
      errors.push(`${label}: no campaign with exactly this name is in the exports${near.length ? `; did you mean ${near.map((name) => JSON.stringify(name)).join(", ")}?` : "."}`);
      return;
    }
    let scoped = campaignRows;
    if (change.ad_group !== undefined) {
      scoped = campaignRows.filter((record) => record.adGroup === change.ad_group);
      if (scoped.length === 0) {
        errors.push(`${label}: the ad group ${JSON.stringify(change.ad_group)} is not in this campaign in the exports.`);
        return;
      }
    }
    const evidence = scoped.map((record) => ({ file: record.file, line: record.line }));
    const row: Record<string, string> = { Account: account, Campaign: change.campaign, "Ad group": change.ad_group ?? "", Reason: change.reason };
    let previous: string | null = null;
    let next: string | null = null;
    switch (change.action) {
      case "set_budget": {
        if (change.budget === undefined || change.currency === undefined) {
          errors.push(`${label}: set_budget needs budget and currency.`);
          return;
        }
        if (change.ad_group !== undefined) {
          errors.push(`${label}: a budget belongs to the campaign; leave ad_group out.`);
          return;
        }
        const currencies = new Set(campaignRows.map((record) => record.currency).filter((value): value is string => value !== null));
        const wanted = change.currency.toUpperCase();
        if (currencies.size > 0 && !currencies.has(wanted)) {
          errors.push(`${label}: the exports show this campaign in ${[...currencies].join(", ")}, not ${wanted}.`);
          return;
        }
        const current = latest(campaignRows, (record) => record.budget);
        previous = current.value;
        next = `${change.budget} ${wanted}`;
        Object.assign(row, { Action: "Set budget", Budget: String(change.budget), Currency: wanted, "Previous value": current.value ?? "" });
        break;
      }
      case "pause":
      case "enable": {
        const status = change.action === "pause" ? "Paused" : "Enabled";
        // The export's status column is the campaign's; an ad group's own status is not in it.
        const current = change.ad_group === undefined ? latest(scoped, (record) => record.status) : { value: null };
        previous = current.value;
        next = status;
        Object.assign(row, {
          Action: change.action === "pause" ? "Pause" : "Enable",
          ...(change.ad_group !== undefined ? { "Ad group status": status } : { "Campaign status": status }),
          "Previous value": current.value ?? "",
        });
        break;
      }
      case "add_ad": {
        if (change.ad_group === undefined || !change.headlines || !change.descriptions || !change.final_url) {
          errors.push(`${label}: add_ad needs ad_group, headlines, descriptions and final_url.`);
          return;
        }
        const check = checkVariant({ id: `change-${index + 1}`, platform: "google_rsa", headlines: change.headlines, descriptions: change.descriptions, final_url: change.final_url });
        if (!check.ok) {
          errors.push(`${label}: ${check.issues.join(" ")}`);
          return;
        }
        next = change.headlines.join(" | ");
        Object.assign(row, { Action: "Add responsive search ad", "Final URL": change.final_url });
        change.headlines.forEach((text, position) => (row[`Headline ${position + 1}`] = text));
        change.descriptions.forEach((text, position) => (row[`Description ${position + 1}`] = text));
        break;
      }
    }
    rows.push(CHANGE_FILE_COLUMNS.map((column) => row[column] ?? ""));
    summaries.push({ action: change.action, campaign: change.campaign, adGroup: change.ad_group ?? null, previous, next, evidence });
  });
  const csv = [CHANGE_FILE_COLUMNS as readonly string[], ...rows].map((cells) => cells.map(csvCell).join(",")).join("\n") + "\n";
  return { errors, csv: errors.length > 0 ? "" : csv, changes: summaries };
}
