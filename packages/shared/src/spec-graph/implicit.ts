// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Implicit spec nodes (specs/spec-graph.md, "Implicit nodes"): Orvlet's own specs carry no
// frontmatter, so a markdown file under `specs/` or named `SPEC.md` is indexed as a node whose id,
// title and `references` links are derived from its path and text. Pure: no I/O.
import type { Frontmatter } from "./parse.js";

export const IMPLICIT_SPEC_TYPE = "spec";
export const SPECS_DIRECTORY = "specs";
export const SPEC_FILE_NAME = "SPEC.md";

/** True for `specs/**\/*.md` and any file named `SPEC.md` (paths are root-relative with `/`). */
export function isImplicitCandidate(relPath: string): boolean {
  if (!relPath.endsWith(".md")) return false;
  if (relPath.startsWith(`${SPECS_DIRECTORY}/`)) return true;
  const name = relPath.slice(relPath.lastIndexOf("/") + 1);
  return name === SPEC_FILE_NAME;
}

/** `specs/auto-commit.md` becomes `auto-commit`; other files keep their whole path without `.md`. */
export function implicitSpecId(relPath: string): string {
  const withoutExtension = relPath.slice(0, -".md".length);
  return withoutExtension.startsWith(`${SPECS_DIRECTORY}/`)
    ? withoutExtension.slice(SPECS_DIRECTORY.length + 1)
    : withoutExtension;
}

/** The text of the first level-one heading outside a code fence. */
export function firstHeading(content: string): string | undefined {
  let fence: string | undefined;
  for (const raw of content.split("\n")) {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    const marker = /^\s*(`{3,}|~{3,})/u.exec(line)?.[1];
    if (marker) {
      if (fence === undefined) fence = marker[0];
      else if (marker[0] === fence) fence = undefined;
      continue;
    }
    if (fence !== undefined) continue;
    const heading = /^#\s+(.+?)\s*#*\s*$/u.exec(line)?.[1];
    if (heading) return heading;
  }
  return undefined;
}

const LINK_PATTERN = /\[[^\]]*\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/gu;

/** Relative `.md` link targets of inline markdown links, without anchors, queries or URLs. */
export function markdownLinkTargets(content: string): string[] {
  const found = new Set<string>();
  for (const match of content.matchAll(LINK_PATTERN)) {
    const raw = match[1];
    if (raw === undefined || /^[a-z][a-z0-9+.-]*:/iu.test(raw) || raw.startsWith("#") || raw.startsWith("/")) continue;
    const target = raw.split("#")[0]?.split("?")[0] ?? "";
    if (!target.endsWith(".md")) continue;
    try {
      found.add(decodeURIComponent(target));
    } catch {
      found.add(target);
    }
  }
  return [...found];
}

/** Resolves `target` against the directory of `fromRel`; undefined when it leaves the root. */
export function resolveRelativeLink(fromRel: string, target: string): string | undefined {
  const parts = fromRel.split("/").slice(0, -1);
  for (const segment of target.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (parts.length === 0) return undefined;
      parts.pop();
    } else {
      parts.push(segment);
    }
  }
  return parts.join("/");
}

/** The frontmatter an implicit node presents to the graph; `references` hold already-resolved ids. */
export function implicitFrontmatter(relPath: string, title: string | undefined, references: readonly string[]): Frontmatter {
  const fm: Frontmatter = {
    id: implicitSpecId(relPath),
    type: IMPLICIT_SPEC_TYPE,
    title: title ?? implicitSpecId(relPath),
  };
  if (references.length > 0) fm.references = [...references];
  return fm;
}
