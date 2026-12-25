// ============================================================
// Creative variant checks against published platform text limits
// (specs/campaign-workbench.md, parity row 1521). Lengths count Unicode code points.
// ============================================================

import type { CampaignVariant, CampaignVariantCheck } from "@orvlet/contracts";

interface PlatformLimits {
  headlines: { min: number; max: number; chars: number | null };
  descriptions: { min: number; max: number; chars: number | null };
  label: string;
}

export const VARIANT_LIMITS: Record<CampaignVariant["platform"], PlatformLimits> = {
  google_rsa: { label: "Google Ads responsive search ad", headlines: { min: 3, max: 15, chars: 30 }, descriptions: { min: 2, max: 4, chars: 90 } },
  meta: { label: "Meta ad (recommended lengths)", headlines: { min: 1, max: 5, chars: 40 }, descriptions: { min: 1, max: 5, chars: 125 } },
  generic: { label: "generic ad", headlines: { min: 1, max: 15, chars: null }, descriptions: { min: 1, max: 15, chars: null } },
};

export const VARIANT_WIDTH_NOTE =
  "Lengths count Unicode code points; some platforms count double-width characters twice, so check such text in the platform's editor.";

function length(text: string): number {
  return [...text].length;
}

function shouting(text: string): boolean {
  const letters = text.replace(/[^\p{L}]/gu, "");
  return letters.length > 3 && letters === letters.toUpperCase() && letters !== letters.toLowerCase();
}

export function checkVariant(variant: CampaignVariant): CampaignVariantCheck {
  const limits = VARIANT_LIMITS[variant.platform];
  const issues: string[] = [];
  const lines = (kind: "headlines" | "descriptions") => {
    const rule = limits[kind];
    const list = variant[kind];
    const singular = kind === "headlines" ? "Headline" : "Description";
    if (list.length < rule.min || list.length > rule.max) {
      issues.push(`${limits.label}: ${list.length} ${kind}; ${rule.min}–${rule.max} are allowed.`);
    }
    const seen = new Map<string, number>();
    return list.map((text, index) => {
      const count = length(text);
      if (text.trim() === "") issues.push(`${singular} ${index + 1} is empty.`);
      if (rule.chars !== null && count > rule.chars) {
        issues.push(`${singular} ${index + 1} has ${count} characters; the limit is ${rule.chars}: ${JSON.stringify(text)}`);
      }
      if (shouting(text)) issues.push(`${singular} ${index + 1} is in all capitals, which platforms usually reject: ${JSON.stringify(text)}`);
      const normalized = text.trim().toLowerCase();
      const previous = seen.get(normalized);
      if (normalized && previous !== undefined) issues.push(`${singular} ${index + 1} repeats ${singular.toLowerCase()} ${previous + 1}.`);
      else seen.set(normalized, index);
      return { text, length: count, limit: rule.chars };
    });
  };
  const headlines = lines("headlines");
  const descriptions = lines("descriptions");
  if (variant.final_url !== undefined) {
    let ok = false;
    try {
      ok = new URL(variant.final_url).protocol === "https:";
    } catch {
      ok = false;
    }
    if (!ok) issues.push(`The final URL must be an https:// address: ${JSON.stringify(variant.final_url)}`);
  }
  return { id: variant.id, platform: variant.platform, ok: issues.length === 0, issues, headlines, descriptions };
}
