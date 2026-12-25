/**
 * Open source licences viewer data (Settings > About, row 3130). Parses the generated
 * `THIRD-PARTY-NOTICES.md` that ships inside the app; nothing is fetched. Pure.
 */

export interface OpenSourceLicenseEntry {
  /** Stable id: `npm:<name>@<version>` or `copied:<name>` or `embedded:<n>`. */
  id: string;
  name: string;
  version?: string;
  /** The licence identifier from the package metadata, or "See notice" when none is recorded. */
  license: string;
  /** Where the component comes from. */
  component: "npm package" | "Copied source" | "Embedded component";
}

export interface OpenSourceLicenseList {
  entries: OpenSourceLicenseEntry[];
}

export interface OpenSourceLicenseDetail {
  id: string;
  /** Full notice texts that cover the component, each with the file it came from. */
  notices: Array<{ source: string; text: string }>;
}

export interface ParsedThirdPartyNotices {
  list: OpenSourceLicenseList;
  /** Notice texts by owner (`name@version` or a copied component's name). */
  textsByOwner: Map<string, Array<{ source: string; text: string }>>;
}

const NPM_LINE = /^- ((?:@[^/\s]+\/)?[^@\s]+)@(\S+) — (.+)$/u;
const COPIED_LINE = /^- (.+?) \(([^)]+)\): (.+)$/u;
const NOTICE_OWNER = /^- (.+?): (.+)$/u;

/** Splits the markdown into sections by `## ` heading, keeping each section's lines. */
function sections(lines: readonly string[]): Map<string, string[]> {
  const result = new Map<string, string[]>();
  let current: string[] | undefined;
  for (const line of lines) {
    if (line.startsWith("## ")) {
      current = [];
      result.set(line.slice(3).trim(), current);
    } else if (current) {
      current.push(line);
    }
  }
  return result;
}

export function parseThirdPartyNotices(markdown: string): ParsedThirdPartyNotices {
  const lines = markdown.split("\n");
  const byHeading = sections(lines.slice(0, lines.findIndex((line) => line === "## License and NOTICE texts") + 1 || lines.length));
  const entries: OpenSourceLicenseEntry[] = [];
  const seen = new Set<string>();
  for (const line of byHeading.get("npm packages") ?? []) {
    const match = NPM_LINE.exec(line);
    if (!match) continue;
    const id = `npm:${match[1]}@${match[2]}`;
    if (seen.has(id)) continue;
    seen.add(id);
    entries.push({ id, name: match[1]!, version: match[2]!, license: match[3]!.trim(), component: "npm package" });
  }
  for (const line of byHeading.get("Copied source and assets") ?? []) {
    const match = COPIED_LINE.exec(line);
    if (!match) continue;
    const id = `copied:${match[1]}`;
    if (seen.has(id)) continue;
    seen.add(id);
    entries.push({ id, name: match[1]!, license: match[2]!.trim(), component: "Copied source" });
  }
  let embeddedIndex = 0;
  for (const line of byHeading.get("Embedded native and WASM components") ?? []) {
    if (!line.startsWith("- ")) continue;
    const name = line.slice(2).split(";")[0]!.trim();
    embeddedIndex += 1;
    entries.push({ id: `embedded:${embeddedIndex}`, name, license: "See notice", component: "Embedded component" });
  }

  // Notice blocks: `### Notice <hash>`, a list of `- owner: file`, then one fenced text.
  const textsByOwner = new Map<string, Array<{ source: string; text: string }>>();
  const start = lines.findIndex((line) => line === "## License and NOTICE texts");
  let index = start < 0 ? lines.length : start + 1;
  while (index < lines.length) {
    if (!lines[index]!.startsWith("### Notice ")) {
      index += 1;
      continue;
    }
    index += 1;
    const owners: Array<{ owner: string; source: string }> = [];
    while (index < lines.length && !/^`{3,}text$/u.test(lines[index]!) && !lines[index]!.startsWith("### Notice ")) {
      const owner = NOTICE_OWNER.exec(lines[index]!);
      if (owner) owners.push({ owner: owner[1]!, source: owner[2]! });
      index += 1;
    }
    const fence = /^(`{3,})text$/u.exec(lines[index] ?? "");
    if (!fence) continue;
    index += 1;
    const text: string[] = [];
    while (index < lines.length && lines[index] !== fence[1]) {
      text.push(lines[index]!);
      index += 1;
    }
    index += 1;
    const body = text.join("\n");
    for (const { owner, source } of owners) {
      const list = textsByOwner.get(owner) ?? [];
      list.push({ source, text: body });
      textsByOwner.set(owner, list);
    }
  }
  return { list: { entries }, textsByOwner };
}

/** The notices that cover one entry (an npm package by `name@version`, a copied component by name). */
export function licenseDetailFor(parsed: ParsedThirdPartyNotices, entry: OpenSourceLicenseEntry): OpenSourceLicenseDetail {
  const owner = entry.version ? `${entry.name}@${entry.version}` : entry.name;
  return { id: entry.id, notices: parsed.textsByOwner.get(owner) ?? [] };
}

/** Case-insensitive search over name, version, licence id and component. */
export function searchLicenseEntries(entries: readonly OpenSourceLicenseEntry[], query: string): OpenSourceLicenseEntry[] {
  const terms = query.toLowerCase().split(/\s+/u).filter(Boolean);
  if (terms.length === 0) return [...entries];
  return entries.filter((entry) => {
    const haystack = `${entry.name} ${entry.version ?? ""} ${entry.license} ${entry.component}`.toLowerCase();
    return terms.every((term) => haystack.includes(term));
  });
}
