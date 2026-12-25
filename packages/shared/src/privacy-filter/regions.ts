// International privacy filter presets (specs/privacy-filter.md, "Regional presets", row 2588).
// Each preset names the identifier formats of a region and a sample that shows what it masks before
// anything is sent. Pure data plus a preview; nothing here touches the network.
import {
  PRIVACY_FILTER_CATEGORY_LABEL,
  type PrivacyFilterBuiltinCategory,
} from "./categories.js";
import { PrivacyRedactionMap } from "./redaction-map.js";

export const PRIVACY_FILTER_REGION_IDS = ["us", "eu", "uk", "ca", "au", "in", "br", "jp"] as const;
export type PrivacyFilterRegionId = (typeof PRIVACY_FILTER_REGION_IDS)[number];

export interface PrivacyFilterRegionPreset {
  id: PrivacyFilterRegionId;
  label: string;
  /** What the preset adds beyond the generic secret, email, phone, card, IBAN and IP groups. */
  summary: string;
  categories: readonly PrivacyFilterBuiltinCategory[];
  /** One short sample per regional identifier format, shown masked in the picker. */
  samples: readonly string[];
}

const GENERIC: readonly PrivacyFilterBuiltinCategory[] = ["secret", "email", "phone", "card", "ip"];

export const PRIVACY_FILTER_REGION_PRESETS: readonly PrivacyFilterRegionPreset[] = [
  {
    id: "us",
    label: "United States",
    summary: "US social security numbers, plus secrets, e-mail, phone, cards and IP addresses.",
    categories: [...GENERIC, "ssn"],
    samples: ["SSN 219-09-9999", "Call (555) 234-5678", "Card 4111 1111 1111 1111"],
  },
  {
    id: "eu",
    label: "European Union",
    summary: "IBAN bank accounts, plus secrets, e-mail, phone, cards and IP addresses.",
    categories: [...GENERIC, "iban"],
    samples: ["IBAN DE89 3704 0044 0532 0130 00", "Card 4111 1111 1111 1111"],
  },
  {
    id: "uk",
    label: "United Kingdom",
    summary: "National Insurance and NHS numbers, IBAN accounts, plus the generic groups.",
    categories: [...GENERIC, "iban", "uk_nino", "uk_nhs"],
    samples: ["NI number AB 12 34 56 C", "NHS number 943 476 5919"],
  },
  {
    id: "ca",
    label: "Canada",
    summary: "Social Insurance Numbers, plus secrets, e-mail, phone, cards and IP addresses.",
    categories: [...GENERIC, "ca_sin"],
    samples: ["SIN 046 454 286"],
  },
  {
    id: "au",
    label: "Australia",
    summary: "Tax File Numbers, plus secrets, e-mail, phone, cards and IP addresses.",
    categories: [...GENERIC, "au_tfn"],
    samples: ["TFN 123 456 782"],
  },
  {
    id: "in",
    label: "India",
    summary: "Aadhaar and PAN identifiers, plus secrets, e-mail, phone, cards and IP addresses.",
    categories: [...GENERIC, "in_aadhaar", "in_pan"],
    samples: ["Aadhaar 2345 6789 0125", "PAN ABCPD1234E"],
  },
  {
    id: "br",
    label: "Brazil",
    summary: "CPF numbers, plus secrets, e-mail, phone, cards and IP addresses.",
    categories: [...GENERIC, "br_cpf"],
    samples: ["CPF 529.982.247-25"],
  },
  {
    id: "jp",
    label: "Japan",
    summary: "My Number identifiers, plus secrets, e-mail, phone, cards and IP addresses.",
    categories: [...GENERIC, "jp_mynumber"],
    samples: ["My number 1234 5678 9018"],
  },
];

const PRESET_BY_ID = new Map(PRIVACY_FILTER_REGION_PRESETS.map((preset) => [preset.id, preset]));

export function privacyFilterRegionPreset(id: string): PrivacyFilterRegionPreset | undefined {
  return PRESET_BY_ID.get(id as PrivacyFilterRegionId);
}

/** The detector groups a set of presets turns on, in the fixed category order. */
export function privacyFilterRegionCategories(
  regions: readonly string[],
): PrivacyFilterBuiltinCategory[] {
  const wanted = new Set<PrivacyFilterBuiltinCategory>();
  for (const region of regions) {
    for (const category of PRESET_BY_ID.get(region as PrivacyFilterRegionId)?.categories ?? []) wanted.add(category);
  }
  return [...wanted];
}

export interface PrivacyFilterRegionPreview {
  id: PrivacyFilterRegionId;
  label: string;
  /** Human labels of the groups this preset turns on. */
  masks: string[];
  /** Sample lines with the values replaced, exactly as the filter would send them. */
  samples: { before: string; after: string }[];
}

/** What one preset masks, with its samples already masked, for the settings preview. */
export function privacyFilterRegionPreview(id: PrivacyFilterRegionId): PrivacyFilterRegionPreview {
  const preset = PRESET_BY_ID.get(id)!;
  const map = new PrivacyRedactionMap();
  return {
    id: preset.id,
    label: preset.label,
    masks: preset.categories.map((category) => PRIVACY_FILTER_CATEGORY_LABEL[category]),
    samples: preset.samples.map((before) => ({
      before,
      after: map.mask(before, { categories: preset.categories }).text,
    })),
  };
}
