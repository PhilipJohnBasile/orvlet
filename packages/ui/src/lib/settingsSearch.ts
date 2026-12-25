// Settings as palette results (specs/ui-redesign.md, row P0-1): every stored switch and closed choice, plus every
// settings page, is searchable by name. The entries are derived from the settings schema and the page list, so a new
// setting appears without editing the palette.
import type { AppSettingFieldDescription } from "@orvlet/shared/validationAppSettings";

export interface SettingsSearchEntry {
  /** Unique result id. */
  id: string;
  label: string;
  kind: "section" | "boolean" | "enum";
  /** The stored key for `boolean` and `enum` entries. */
  key?: string;
  /** The Settings page for `section` entries. */
  section?: string;
  /** Optional space-separated search keywords (e.g. group name such as "models"). */
  keywords?: string;
  options?: string[];
}

/** `companionPetEnabled` -> `Companion pet enabled`; known acronyms keep their casing (`modelIoFullRetention` -> `Model I/O full retention`). */
const ACRONYMS = new Map([
  ["ai", "AI"], ["api", "API"], ["asr", "ASR"], ["cli", "CLI"], ["cpu", "CPU"], ["dns", "DNS"],
  ["gpu", "GPU"], ["http", "HTTP"], ["id", "ID"], ["io", "I/O"], ["ip", "IP"], ["json", "JSON"],
  ["llm", "LLM"], ["mcp", "MCP"], ["ml", "ML"], ["ocr", "OCR"], ["os", "OS"], ["pdf", "PDF"],
  ["ram", "RAM"], ["sdk", "SDK"], ["sql", "SQL"], ["ssh", "SSH"], ["stt", "STT"], ["tls", "TLS"],
  ["ttl", "TTL"], ["tts", "TTS"], ["ui", "UI"], ["url", "URL"], ["ux", "UX"], ["vram", "VRAM"],
]);
/**
 * Stored keys that keep a retired feature name (specs/appshots.md): the key stays, the label uses the
 * name the app shows (`appshotIncludeAppText` -> `Window capture include app text`).
 */
const RETIRED_KEY_PREFIXES: ReadonlyArray<readonly [RegExp, string]> = [[/^appshots?(?=[A-Z]|$)/u, "windowCapture"]];
export function humanizeSettingKey(key: string): string {
  const shown = RETIRED_KEY_PREFIXES.reduce((value, [prefix, name]) => value.replace(prefix, name), key);
  const words = shown
    .replace(/([a-z0-9])([A-Z])/gu, "$1 $2")
    .replace(/[_-]+/gu, " ")
    .trim()
    .toLowerCase();
  const cased = words.split(" ").map((word) => ACRONYMS.get(word) ?? word).join(" ");
  return cased.charAt(0).toUpperCase() + cased.slice(1);
}

export function buildSettingsSearchEntries(
  fields: readonly AppSettingFieldDescription[],
  sections: ReadonlyArray<{ id: string; title: string; keywords?: string }>,
): SettingsSearchEntry[] {
  const entries: SettingsSearchEntry[] = sections.map((section) => ({
    id: `section:${section.id}`,
    label: section.title.toLowerCase().endsWith("settings") ? section.title : `${section.title} settings`,
    kind: "section",
    section: section.id,
    ...(section.keywords ? { keywords: section.keywords } : {}),
  }));
  for (const field of fields) {
    if (field.kind === "other") continue;
    const label = humanizeSettingKey(field.key);
    entries.push({
      id: `setting:${field.key}`,
      // A boolean's label is the setting's name, not a claim that it is on: "Model I/O full
      // retention", then the value column says "Off".
      label: field.kind === "boolean" ? label.replace(/ enabled$/u, "") : label,
      kind: field.kind,
      key: field.key,
      ...(field.options ? { options: field.options } : {}),
    });
  }
  return entries;
}

function score(entry: SettingsSearchEntry, tokens: string[]): number {
  const label = entry.label.toLowerCase();
  const labelWords = label.split(" ");
  const key = (entry.key ?? "").toLowerCase();
  const keywords = (entry.keywords ?? "").toLowerCase();
  let total = 0;
  for (const token of tokens) {
    const singular = token.length > 3 && token.endsWith("s") ? token.slice(0, -1) : null;
    if (label.startsWith(token) || (singular !== null && label.startsWith(singular))) total += 3;
    else if (
      labelWords.some((word) => word.startsWith(token) || (singular !== null && word.startsWith(singular)))
    ) {
      total += 2;
    } else if (
      label.includes(token) ||
      key.includes(token) ||
      keywords.includes(token) ||
      (singular !== null && (label.includes(singular) || key.includes(singular) || keywords.includes(singular)))
    ) {
      total += 1;
    } else return 0;
  }
  return total;
}

/** Entries whose name contains every word of the query, best match first (a settings page ranks after a setting of equal score). */
export function searchSettingsEntries(entries: readonly SettingsSearchEntry[], query: string, limit = 8): SettingsSearchEntry[] {
  const tokens = query.toLowerCase().split(/\s+/u).filter(Boolean);
  if (tokens.length === 0) return [];
  return entries
    .map((entry, index) => ({ entry, index, value: score(entry, tokens) }))
    .filter((item) => item.value > 0)
    .sort((a, b) => b.value - a.value || Number(a.entry.kind === "section") - Number(b.entry.kind === "section") || a.index - b.index)
    .slice(0, limit)
    .map((item) => item.entry);
}

const SETTING_ENUM_LABELS: Record<string, string> = {
  "orvlet-dark": "Dark",
  "orvlet-dim": "Dim",
  "orvlet-light": "Light",
  system: "System",
};

/** The value shown beside a result. */
export function formatSettingValue(entry: SettingsSearchEntry, value: unknown): string {
  if (entry.kind === "boolean") return value === true ? "On" : "Off";
  if (entry.kind === "enum") {
    if (typeof value !== "string") return "";
    return SETTING_ENUM_LABELS[value] ?? value;
  }
  return "";
}

/** The next choice when an enum result is chosen: it cycles through the options. */
export function nextSettingChoice(options: readonly string[], current: unknown): string | undefined {
  if (options.length === 0) return undefined;
  const index = options.indexOf(String(current));
  return options[(index + 1) % options.length];
}
