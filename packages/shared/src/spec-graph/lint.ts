// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Spec lint and link repair (specs/spec-lint.md, row 2099). Pure: the caller passes the indexed specs with
// their text. The lint finds files that start a frontmatter block without the required fields, `[[id]]`
// links in a spec body that match no spec, and shapes the graph cannot honour; the repair plan lists every
// inbound link to a spec that is about to be renamed.
import { LINK_KINDS, linkTargets, type SpecGraph } from "./graph.js";
import { FIELDS, type Frontmatter, SPEC_STATUSES, parseFile, REQUIRED_FIELDS, scalar, type LinkKind } from "./parse.js";

export type LintRule = "missing-frontmatter-field" | "unresolved-wiki-link" | "invalid-id" | "self-link" | "unknown-status" | "duplicate-list-entry";

export interface LintFinding {
  rule: LintRule;
  path: string;
  /** The spec id when the file is an explicit node. */
  id?: string;
  message: string;
  line?: number;
}

export interface LintEntry {
  path: string;
  content: string;
  frontmatter: Frontmatter;
  implicit: boolean;
}

const ID_SHAPE = /^[a-z0-9][a-z0-9._/-]*$/u;
const WIKI = /\[\[([A-Za-z0-9][A-Za-z0-9._/-]*)(?:#[^\]\n|]*)?(?:\|[^\]\n]*)?\]\]/gu;

export interface WikiLink {
  target: string;
  line: number;
}

/** `[[id]]`, `[[id#section]]` and `[[id|label]]` in a body, ignoring fenced and inline code. */
export function extractWikiLinks(body: string): WikiLink[] {
  const links: WikiLink[] = [];
  let fence: string | null = null;
  body.split("\n").forEach((rawLine, index) => {
    const marker = /^\s*(```+|~~~+)/u.exec(rawLine)?.[1];
    if (marker) {
      if (fence === null) fence = marker[0]!;
      else if (marker[0] === fence) fence = null;
      return;
    }
    if (fence !== null) return;
    const line = rawLine.replace(/`[^`\n]*`/gu, (match) => " ".repeat(match.length));
    for (const match of line.matchAll(WIKI)) links.push({ target: match[1]!.trim(), line: index + 1 });
  });
  return links;
}

/** First line of the body in the whole file (the frontmatter block is counted). */
function bodyOffset(content: string): number {
  const parsed = parseFile(content);
  const total = content.split("\n").length;
  return total - parsed.body.split("\n").length;
}

export function lintSpecEntries(entries: readonly LintEntry[], graph: SpecGraph): LintFinding[] {
  const findings: LintFinding[] = [];
  for (const entry of entries) {
    const parsed = parseFile(entry.content);
    const id = scalar(entry.frontmatter, FIELDS.id);
    // A file that opens a frontmatter block must carry the required fields.
    if (parsed.frontmatter !== null) {
      const missing = REQUIRED_FIELDS.filter((field) => scalar(parsed.frontmatter!, field) === undefined);
      if (missing.length > 0) {
        findings.push({
          rule: "missing-frontmatter-field",
          path: entry.path,
          ...(id ? { id } : {}),
          message: `${entry.path} has a frontmatter block but no ${missing.join(", ")}.`,
        });
      }
    }
    for (const link of extractWikiLinks(parsed.body)) {
      if (!graph.nodes.has(link.target)) {
        findings.push({
          rule: "unresolved-wiki-link",
          path: entry.path,
          ...(id ? { id } : {}),
          line: link.line + bodyOffset(entry.content),
          message: `${entry.path}: [[${link.target}]] matches no spec.`,
        });
      }
    }
    if (entry.implicit || parsed.frontmatter === null) continue;
    const fm = entry.frontmatter;
    if (id !== undefined && !ID_SHAPE.test(id)) {
      findings.push({ rule: "invalid-id", path: entry.path, id, message: `${entry.path}: id "${id}" must be lowercase letters, digits, ".", "_", "-" or "/" and start with a letter or digit.` });
    }
    const status = scalar(fm, FIELDS.status);
    if (status !== undefined && !(SPEC_STATUSES as readonly string[]).includes(status)) {
      findings.push({ rule: "unknown-status", path: entry.path, ...(id ? { id } : {}), message: `${entry.path}: status "${status}" is not one of ${SPEC_STATUSES.join(", ")}.` });
    }
    for (const kind of LINK_KINDS) {
      const targets = linkTargets(fm, kind);
      if (id !== undefined && targets.includes(id)) {
        findings.push({ rule: "self-link", path: entry.path, id, message: `${entry.path}: ${kind} points at the spec itself.` });
      }
      const repeated = targets.filter((target, index) => targets.indexOf(target) !== index);
      if (repeated.length > 0) {
        findings.push({ rule: "duplicate-list-entry", path: entry.path, ...(id ? { id } : {}), message: `${entry.path}: ${kind} lists ${[...new Set(repeated)].join(", ")} more than once.` });
      }
    }
  }
  return findings;
}

export interface LinkRepairPlan {
  oldId: string;
  newId: string;
  /** Frontmatter links to change: the edit is what SpecEditFrontmatter takes. */
  frontmatter: Array<{ path: string; kind: LinkKind; edit: { set?: Record<string, string>; removeList?: Record<string, string[]>; addList?: Record<string, string[]> } }>;
  /** Body `[[oldId]]` links to rewrite, with their line numbers in the file. */
  wiki: Array<{ path: string; lines: number[] }>;
}

/** Every inbound link to `oldId`, and the edits that point them at `newId`. */
export function planLinkRepair(entries: readonly LintEntry[], graph: SpecGraph, oldId: string, newId: string): LinkRepairPlan {
  const plan: LinkRepairPlan = { oldId, newId, frontmatter: [], wiki: [] };
  for (const entry of entries) {
    const id = scalar(entry.frontmatter, FIELDS.id);
    if (!entry.implicit && id !== undefined && graph.nodes.get(id)?.path === entry.path) {
      for (const kind of LINK_KINDS) {
        if (!linkTargets(entry.frontmatter, kind).includes(oldId)) continue;
        plan.frontmatter.push({
          path: entry.path,
          kind,
          edit: kind === FIELDS.parent ? { set: { [FIELDS.parent]: newId } } : { removeList: { [kind]: [oldId] }, addList: { [kind]: [newId] } },
        });
      }
    }
    const parsed = parseFile(entry.content);
    const offset = bodyOffset(entry.content);
    const lines = extractWikiLinks(parsed.body).filter((link) => link.target === oldId).map((link) => link.line + offset);
    if (lines.length > 0) plan.wiki.push({ path: entry.path, lines });
  }
  return plan;
}
