// Row 2380 (specs/knowledge-link-import.md): the pure parts of the "Import links" dialog. A pasted list becomes a bounded list of
// distinct http(s) links, and each per-link result becomes one line of text.
import type { LinkImportResult } from "@orvlet/services";

/** Most links one import takes; the Host enforces the same bound (`KNOWLEDGE_LINK_IMPORT_MAX_URLS`). */
export const LINK_IMPORT_UI_MAX_URLS = 50;

/** One link per line (commas and spaces also separate); blank lines dropped, repeats kept once, in the order typed. */
export function parseLinkList(text: string): string[] {
  const seen = new Set<string>();
  const links: string[] = [];
  for (const raw of text.split(/[\s,]+/u)) {
    const link = raw.trim();
    if (!link || seen.has(link)) continue;
    seen.add(link);
    links.push(link);
  }
  return links;
}

const KIND_LABEL: Record<"html" | "pdf" | "file", string> = { html: "Web page", pdf: "PDF", file: "File" };

function sizeText(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** "Saved as a PDF (13.0 KB)" or "Failed: The server answered 404." */
export function linkResultText(result: LinkImportResult): string {
  return result.status === "saved"
    ? `Saved as ${KIND_LABEL[result.kind]} (${sizeText(result.bytes)})`
    : `Failed: ${result.reason}`;
}

/** "3 saved, 1 failed". */
export function linkImportSummary(results: readonly LinkImportResult[]): string {
  const saved = results.filter((result) => result.status === "saved").length;
  const failed = results.length - saved;
  return `${saved} saved, ${failed} failed`;
}
