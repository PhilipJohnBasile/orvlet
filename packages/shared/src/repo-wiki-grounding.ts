/**
 * Grounding check for model-written wiki prose (specs/repo-wiki.md, "Grounding check", row 1619):
 * every `path:line` the prose cites must be a citation of its page's listing, and every file path
 * it names must be one of the page's files. Pure; also splits prose into text and citation parts
 * so the surface can make inline citations clickable.
 */
import type { RepoWikiCitation, RepoWikiPage } from "./repo-wiki.js";

export const REPO_WIKI_GROUNDING_MAX_LISTED = 20;

export interface RepoWikiProseGrounding {
  /** Distinct `path:line` citations in the prose. */
  citations: number;
  /** Of those, how many are citations of the page's listing. */
  grounded: number;
  /** Cited `path:line` that the listing does not cite. */
  ungrounded: string[];
  /** Backticked file paths the prose names that are not files of this page. */
  unknownPaths: string[];
}

const CITATION = /([A-Za-z0-9_@()+.-]+(?:\/[A-Za-z0-9_@()+.-]+)*\.[A-Za-z0-9]+):(\d+)/gu;
const BACKTICKED = /`([^`\s]+)`/gu;
const PATH_LIKE = /^(?:[A-Za-z0-9_@()+.-]+\/)*[A-Za-z0-9_@()+-][A-Za-z0-9_@()+.-]*\.[A-Za-z0-9]{1,8}$/u;

function listedFiles(page: Pick<RepoWikiPage, "body" | "citations">): Set<string> {
  const files = new Set(page.citations.map((citation) => citation.path));
  for (const match of page.body.matchAll(/^- `([^`]+)`\s*$/gmu)) files.add(match[1]!);
  for (const match of page.body.matchAll(CITATION)) files.add(match[1]!);
  return files;
}

export function checkRepoWikiProseGrounding(
  prose: string,
  page: Pick<RepoWikiPage, "body" | "citations">,
): RepoWikiProseGrounding {
  const cited = new Set(page.citations.map((citation) => `${citation.path}:${citation.line}`));
  for (const match of page.body.matchAll(CITATION)) cited.add(`${match[1]}:${match[2]}`);
  const files = listedFiles(page);
  const found = new Set<string>();
  for (const match of prose.matchAll(CITATION)) found.add(`${match[1]}:${match[2]}`);
  const ungrounded = [...found].filter((citation) => !cited.has(citation));
  const unknownPaths = new Set<string>();
  for (const match of prose.matchAll(BACKTICKED)) {
    const token = match[1]!.replace(/:\d+$/u, "");
    if (PATH_LIKE.test(token) && token.includes("/") && !files.has(token)) unknownPaths.add(token);
  }
  return {
    citations: found.size,
    grounded: found.size - ungrounded.length,
    ungrounded: ungrounded.slice(0, REPO_WIKI_GROUNDING_MAX_LISTED),
    unknownPaths: [...unknownPaths].slice(0, REPO_WIKI_GROUNDING_MAX_LISTED),
  };
}

/** Whether a page's listing has any `path:line` citation prose could cite (only such pages get prose). */
export function repoWikiPageHasLineCitations(page: Pick<RepoWikiPage, "body" | "citations">): boolean {
  return page.citations.length > 0 || new RegExp(CITATION.source, "u").test(page.body);
}

/** Prose is kept only when it names no unknown file and cites only lines its listing cites. */
export function isRepoWikiProseGrounded(grounding: RepoWikiProseGrounding): boolean {
  return grounding.ungrounded.length === 0 && grounding.unknownPaths.length === 0;
}

export type RepoWikiProsePart = { kind: "text"; text: string } | { kind: "citation"; citation: Pick<RepoWikiCitation, "path" | "line">; text: string };

/** Splits prose into plain text and `path:line` citation parts (backticks around a citation are dropped). */
export function splitRepoWikiProse(prose: string): RepoWikiProsePart[] {
  const parts: RepoWikiProsePart[] = [];
  let last = 0;
  for (const match of prose.matchAll(new RegExp(`\`?${CITATION.source}\`?`, "gu"))) {
    const start = match.index ?? 0;
    if (start > last) parts.push({ kind: "text", text: prose.slice(last, start) });
    parts.push({ kind: "citation", citation: { path: match[1]!, line: Number(match[2]) }, text: `${match[1]}:${match[2]}` });
    last = start + match[0].length;
  }
  if (last < prose.length) parts.push({ kind: "text", text: prose.slice(last) });
  return parts;
}
