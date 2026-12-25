/**
 * Remote paper search for the research library (specs/model-lab-research-library.md, search leg):
 * one bounded metadata request to the single source the user picked, called only from an explicit
 * search submit. Search persists nothing; adding a candidate re-runs the normal admission.
 */
import {
  normalizeArxivId,
  RESEARCH_PAPER_SEARCH_MAX_RESULTS,
  type PaperSearchSource,
  type RemotePaperCandidate,
} from "@orvlet/shared/train-and-export";
import {
  fetchBounded,
  MAX_METADATA_BYTES,
  parseArxivAtomEntries,
  type FetchedPaperMetadata,
  type PaperFetchNetwork,
} from "./researchLibraryFetchV153Row1613.js";

export function arxivSearchUrl(query: string): string {
  const params = new URLSearchParams({
    search_query: `all:${query}`,
    start: "0",
    max_results: String(RESEARCH_PAPER_SEARCH_MAX_RESULTS),
    sortBy: "relevance",
  });
  return `https://export.arxiv.org/api/query?${params.toString()}`;
}

export function hfPapersSearchUrl(query: string): string {
  return `https://huggingface.co/api/papers/search?q=${encodeURIComponent(query)}`;
}

function toCandidate(metadata: FetchedPaperMetadata): RemotePaperCandidate | undefined {
  if (!metadata.arxivId) return undefined;
  return {
    arxivId: metadata.arxivId,
    ...(metadata.title ? { title: metadata.title } : {}),
    ...(metadata.authors?.length ? { authors: metadata.authors } : {}),
    ...(metadata.abstract ? { abstract: metadata.abstract } : {}),
    ...(metadata.publishedAt ? { publishedAt: metadata.publishedAt } : {}),
    sourceUrl: metadata.sourceUrl ?? `https://arxiv.org/abs/${metadata.arxivId}`,
    ...(metadata.pdfUrl ? { pdfUrl: metadata.pdfUrl } : {}),
    inLibrary: false,
  };
}

function readString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.replace(/\s+/gu, " ").trim();
  return trimmed || undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Hugging Face papers search payload: an array of `{ paper: { id, title, authors: [{ name }],
 * summary, publishedAt } }`. Only the paper's own stated fields are kept; the payload's
 * AI-generated summaries/keywords are never used. Entries without a readable arXiv ID are skipped.
 */
export function parseHfPapersSearch(jsonText: string, limit: number): RemotePaperCandidate[] {
  let payload: unknown;
  try {
    payload = JSON.parse(jsonText) as unknown;
  } catch {
    throw new Error("Hugging Face Papers returned an unreadable search response.");
  }
  if (!Array.isArray(payload))
    throw new Error("Hugging Face Papers returned an unreadable search response.");
  const candidates: RemotePaperCandidate[] = [];
  for (const item of payload) {
    if (!isRecord(item) || !isRecord(item.paper)) continue;
    const paper = item.paper;
    const arxivId = typeof paper.id === "string" ? normalizeArxivId(paper.id) : undefined;
    if (!arxivId) continue;
    const authors = Array.isArray(paper.authors)
      ? paper.authors
          .map((author) => (isRecord(author) ? readString(author.name) : undefined))
          .filter((name): name is string => name !== undefined)
          .slice(0, 200)
      : [];
    const title = readString(paper.title);
    const abstract = readString(paper.summary);
    const publishedAt = readString(paper.publishedAt);
    candidates.push({
      arxivId,
      ...(title ? { title } : {}),
      ...(authors.length ? { authors } : {}),
      ...(abstract ? { abstract: abstract.slice(0, 20_000) } : {}),
      ...(publishedAt ? { publishedAt } : {}),
      sourceUrl: `https://huggingface.co/papers/${arxivId}`,
      inLibrary: false,
    });
    if (candidates.length >= limit) break;
  }
  return candidates;
}

/** Exactly one bounded metadata request to the picked source; nothing is stored. */
export async function searchRemotePapers(
  network: PaperFetchNetwork,
  source: PaperSearchSource,
  query: string,
  signal?: AbortSignal,
): Promise<RemotePaperCandidate[]> {
  try {
    const url = source === "arxiv" ? arxivSearchUrl(query) : hfPapersSearchUrl(query);
    const fetched = await fetchBounded(network.fetch, url, MAX_METADATA_BYTES, signal).catch(
      (error: unknown) => {
        if (error instanceof Error && /exceeds the allowed size/u.test(error.message))
          throw new Error("The search returned too much data. Try a narrower search.");
        throw error;
      },
    );
    const text = fetched.bytes.toString("utf8");
    if (source === "huggingface") return parseHfPapersSearch(text, RESEARCH_PAPER_SEARCH_MAX_RESULTS);
    return parseArxivAtomEntries(text, RESEARCH_PAPER_SEARCH_MAX_RESULTS)
      .map(toCandidate)
      .filter((candidate): candidate is RemotePaperCandidate => candidate !== undefined);
  } finally {
    await network.disposeAndWait?.().catch(() => undefined);
  }
}
