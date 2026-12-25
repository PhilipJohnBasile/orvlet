// Side-by-side design variations (specs/design-mode.md, row 2892). Pure helpers: variant file names, the comment that labels a variant,
// and the messages sent to the agent.

const VARIANT_PATH_RE = /^(.*)\.variant-([a-z])\.html$/u;
const VARIANT_COMMENT_RE = /<!--\s*orvlet-variant:\s*(\{[\s\S]*?\})\s*-->/u;

/** The base prototype path and letter of a variant file path, or null for any other path. */
export function parseVariantPath(path: string): { basePath: string; letter: string } | null {
  const match = VARIANT_PATH_RE.exec(path);
  return match?.[1] && match[2] ? { basePath: `${match[1]}.html`, letter: match[2] } : null;
}

/** True only for `<workspace>/design/<name>.variant-<letter>.html`: the one shape "Remove variant" may delete. */
export function isRemovableVariantPath(workspaceRoot: string, path: string): boolean {
  // macOS reports the same folder as /var/... and /private/var/...; compare without that prefix.
  const plain = (value: string) => value.replace(/^\/private(?=\/(?:var|tmp)\/)/u, "");
  const root = plain(workspaceRoot.replace(/[\\/]+$/u, ""));
  const target = plain(path);
  if (!target.startsWith(`${root}/`)) return false;
  const rel = target.slice(root.length + 1);
  return /^design\/[^/\\]+\.variant-[a-z]\.html$/u.test(rel) && !rel.includes("..") && parseVariantPath(rel) !== null;
}

export interface DesignVariantInfo {
  label: string;
  rationale: string;
}

/** The label and one-line rationale from the variant's leading comment; null when absent or malformed. */
export function parseDesignVariant(source: string): DesignVariantInfo | null {
  const match = VARIANT_COMMENT_RE.exec(source.slice(0, 4_000));
  if (!match?.[1]) return null;
  try {
    const value = JSON.parse(match[1]) as { label?: unknown; rationale?: unknown };
    const label = typeof value.label === "string" ? value.label.trim().slice(0, 40) : "";
    const rationale = typeof value.rationale === "string" ? value.rationale.replace(/\s+/gu, " ").trim().slice(0, 200) : "";
    return label ? { label, rationale } : null;
  } catch {
    return null;
  }
}

/** Groups variant files under their base prototype; a variant whose base is absent stays a prototype of its own. */
export function groupDesignVariants<T extends { path: string }>(
  prototypes: readonly T[],
): { bases: T[]; variants: Map<string, T[]> } {
  const paths = new Set(prototypes.map((entry) => entry.path));
  const bases: T[] = [];
  const variants = new Map<string, T[]>();
  for (const entry of prototypes) {
    const parsed = parseVariantPath(entry.path);
    if (parsed && paths.has(parsed.basePath)) {
      const list = variants.get(parsed.basePath) ?? [];
      list.push(entry);
      variants.set(parsed.basePath, list);
    } else bases.push(entry);
  }
  for (const list of variants.values()) list.sort((left, right) => left.path.localeCompare(right.path));
  return { bases, variants };
}

/** The request for three directions of one prototype. */
export function buildVariationsRequest(basePath: string): string {
  const stem = basePath.replace(/\.html$/u, "");
  return [
    `Show 3 directions for ${basePath}.`,
    `Write exactly three alternative files: ${stem}.variant-a.html, ${stem}.variant-b.html and ${stem}.variant-c.html. They must differ in a real way (layout, type pairing, colour mood, density), not cosmetically, and keep the same content and purpose as ${basePath}.`,
    `Each is one complete, self-contained HTML file with no scripts and no remote resources, with a unique id on every section and key element, and it starts with an HTML comment of exactly this form: <!-- orvlet-variant: {"label":"A","rationale":"one line saying how this direction differs"} --> (label B and C for the others). Do not change ${basePath}.`,
  ].join("\n");
}

/** The request to bring one part of a variant into the current draft. */
export function buildVariantMergeRequest(basePath: string, variantPath: string, part: string): string {
  return `Merge into ${basePath}: take ${part.trim()} from ${variantPath} and bring it into the current draft in ${basePath}, in place. Keep the rest of ${basePath} as it is and keep every id. Do not change ${variantPath}.`;
}
