import type { GuardState } from "./state.js";

export const SKIPPED_RESEARCH = "Research status: Skipped by user.\nNo verified shortlist was produced.";
export const RESEARCH_FORMAT = `Use only this format for ## Alternatives Considered (at most five candidates):
Research status: Retrieved sources.

- Name: <name occurring in the extracted page text>
  Source: <actual retrieved URL>
  Evidence: <one exact, single-line excerpt from the extracted-page evidence below, at most 25 words>

Feature gaps: Not assessed.
Copy excerpt characters exactly; do not add quotation marks, Markdown headings or fences absent from the source. No extra comparison prose, gap claims, tables or invented candidates. If no usable sources exist, ask the Research question instead.`;

/** A successful HTTP tool result is provenance, never permission and never proof of absent features. */
export function observeResearch(name: string, output: unknown, pageText?: string): GuardState["evidence"] {
  if (!output || typeof output !== "object") return [];
  const value = output as Record<string, unknown>;
  if (name === "WebFetch") {
    if (typeof value.status !== "number" || value.status < 200 || value.status >= 300 || typeof pageText !== "string" || typeof value.finalUrl !== "string") return [];
    const text = pageText!.trim();
    if (!text || /^(?:no (?:results|titles|content)|the (?:provided )?content is empty|REDIRECT DETECTED)/iu.test(text)) return [];
    try { if (!/^https?:$/u.test(new URL(value.finalUrl).protocol)) return []; } catch { return []; }
    return [{ url: value.finalUrl, text: text.slice(0, 16000) }];
  }
  // Search URLs without their own returned text are leads, not fetched evidence. Fetch candidates.
  return [];
}

export const RESEARCH_PREVIEW_CHARS = 3000;

export function projectResearchEvidence(sources: GuardState["evidence"]): GuardState["evidence"] {
  return sources.map(item => ({ url: item.url, text: item.text.slice(0, RESEARCH_PREVIEW_CHARS) }));
}

export function validateResearch(section: string, sources: GuardState["evidence"], skipped: boolean): void {
  if (skipped) {
    if (section.trim() !== SKIPPED_RESEARCH) throw new Error("Record only the explicit skipped-research status; no verified shortlist was produced.");
    return;
  }
  const lines = section.trim().split("\n").map(line => line.trimEnd()).filter(line => line.trim());
  if (lines.shift() !== "Research status: Retrieved sources." || lines.pop() !== "Feature gaps: Not assessed." || !lines.length || lines.length % 3 || lines.length > 15)
    throw new Error(`Research evidence format required. ${RESEARCH_FORMAT}`);
  const prefix = "Research source evidence must use an actually retrieved URL, its exact name and a short verbatim excerpt; unsupported or contradictory authored claims are refused.";
  const used = new Set<string>();
  for (let i = 0; i < lines.length; i += 3) {
    const name = lines[i]?.match(/^- Name: (.+)$/u)?.[1];
    const url = lines[i + 1]?.match(/^  Source: (https?:\/\/\S+)$/u)?.[1];
    const excerpt = lines[i + 2]?.match(/^  Evidence: (.+)$/u)?.[1];
    const source = url ? sources.find(item => item.url === url) : undefined;
    if (!name || !url || !excerpt) throw new Error(`${prefix} Entry ${i / 3 + 1} is missing Name, Source or Evidence.`);
    if (!source) throw new Error(`${prefix} Source "${url}" is not in retrieved final URLs (${sources.map(item => item.url).join(", ") || "none"}); use the exact finalUrl from Available evidence.`);
    if (used.has(url)) throw new Error(`${prefix} Duplicate Source "${url}".`);
    if (name.length < 2 || !source.text.includes(name)) throw new Error(`${prefix} Name "${name}" does not appear verbatim in ${url}.`);
    if (excerpt.length < 20 || excerpt.split(/\s+/u).length > 25 || !source.text.includes(excerpt))
      throw new Error(`${prefix} Evidence for "${name}" must be 20 characters to 25 words copied verbatim as a single line from ${url}.`);
    used.add(url);
  }
}

/** Match the actual successful call to an existing extracted-page receipt, never its summary. */
export function researchPageText(input: unknown, output: unknown, receipts: ReadonlyArray<{ url: string; finalUrl: string; status: number; ok: boolean; text: string }>): string | undefined {
  if (!input || typeof input !== "object" || !output || typeof output !== "object") return undefined;
  const request = input as Record<string, unknown>, result = output as Record<string, unknown>;
  return [...receipts].reverse().find(receipt => receipt.ok && receipt.url === request.url &&
    receipt.finalUrl === result.finalUrl && receipt.status === result.status)?.text;
}
