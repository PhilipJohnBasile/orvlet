import { tailwindCandidates, jsonCandidates } from "./design-system-extract-sources.js";
import { componentCandidates, scssCandidates } from "./design-system-extract-styles.js";
import type { Candidate, CssDecl, DesignComponentCandidate, DesignExtraction, DesignSourceFinding, DesignTokenKind, DesignTokenMode, DesignTokenRole, ExtractedDesignToken } from "./design-system-extract-types.js";
import { DESIGN_SYSTEM_LIMITS, isSafeTokenValue } from "./design-systems.js";

export type * from "./design-system-extract-types.js";

/**
 * Design-system extraction from a code repository (specs/design-mode.md, "Design systems (row 2893)").
 * Pure and offline: reads CSS custom properties (`:root`, `.dark`, `[data-theme=dark]`, a dark
 * `prefers-color-scheme` block), a Tailwind config's `theme` object (parsed leniently with a small
 * tokenizer, never evaluated) and `theme.json` / `tokens.json`, and names the tokens semantically.
 */

const COLOR_VALUE = /^(?:#[0-9a-f]{3,8}|(?:rgb|rgba|hsl|hsla|hwb|lab|lch|oklab|oklch|color|color-mix)\(.*\)|transparent|currentcolor)$/i;
const HSL_TRIPLE = /^\d+(?:\.\d+)?(?:deg)?\s+\d+(?:\.\d+)?%\s+\d+(?:\.\d+)?%$/;
const LENGTH = /^-?(?:\d*\.)?\d+(?:px|rem|em|%|vw|vh|ch|pt)?$|^calc\(.*\)$|^clamp\(.*\)$/i;
const DARK_SELECTOR = /\.dark\b|\.theme-dark|\.dark-mode|\[data-(?:theme|mode|color-scheme)\s*=\s*["']?dark["']?\]/i;
const LIGHT_SELECTOR = /:root|^html\b|^body\b|\.light\b|\[data-(?:theme|mode|color-scheme)\s*=\s*["']?light["']?\]|^\*$/i;

export function isCodebaseDesignFile(path: string): boolean {
  const name = path.split("/").pop() ?? "";
  if (/\.(?:css|scss|sass|less)$/i.test(name)) return true;
  if (/^tailwind\.config\.[cm]?[jt]s$/i.test(name)) return true;
  if (/^(?:theme|tokens|design-tokens)\.json$/i.test(name)) return true;
  return /^(?:colors|colours|palette|swatches)\.json$/i.test(name) || /palette[^/]*\.json$/i.test(name);
}

function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, (match) => match.replace(/[^\n]/g, " "));
}

/** Declarations of custom properties with the colour mode of the block that holds them. */
function parseCssDeclarations(content: string): CssDecl[] {
  const text = stripComments(content);
  const declarations: CssDecl[] = [];
  const stack: string[] = [];
  let buffer = "";
  let bufferLine = 0;
  let line = 1;
  let quote = "";
  let parens = 0;
  const modeOf = (): DesignTokenMode | null => {
    if (stack.some((head) => /^@media[^{]*prefers-color-scheme\s*:\s*dark/i.test(head))) {
      const rule = [...stack].reverse().find((head) => !head.startsWith("@"));
      return !rule || LIGHT_SELECTOR.test(rule) || DARK_SELECTOR.test(rule) ? "dark" : null;
    }
    const rule = [...stack].reverse().find((head) => !head.startsWith("@"));
    if (!rule) return null;
    if (DARK_SELECTOR.test(rule)) return "dark";
    return rule.split(",").some((part) => LIGHT_SELECTOR.test(part.trim())) ? "light" : null;
  };
  const flush = () => {
    const match = /^(--[\w-]+)\s*:\s*([\s\S]+)$/.exec(buffer.trim());
    const mode = modeOf();
    if (match && mode) {
      declarations.push({
        name: match[1]!,
        value: match[2]!.replace(/\s*!important\s*$/i, "").replace(/\s+/g, " ").trim(),
        mode,
        line: bufferLine || line,
      });
    }
    buffer = "";
    bufferLine = 0;
  };
  for (const char of text) {
    if (char === "\n") line += 1;
    if (quote) {
      buffer += char;
      if (char === quote) quote = "";
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      if (!bufferLine) bufferLine = line;
      buffer += char;
      continue;
    }
    if (char === "(") parens += 1;
    else if (char === ")") parens = Math.max(0, parens - 1);
    if (parens === 0 && char === "{") {
      stack.push(buffer.trim());
      buffer = "";
      bufferLine = 0;
    } else if (parens === 0 && char === "}") {
      flush();
      stack.pop();
    } else if (parens === 0 && char === ";") {
      flush();
    } else {
      if (!bufferLine && !/\s/.test(char)) bufferLine = line;
      buffer += char;
    }
  }
  return declarations;
}

type VarMap = Map<string, { value: string; line: number }>;

function resolveVars(value: string, mode: DesignTokenMode, maps: Record<DesignTokenMode, VarMap>, depth = 0): string | null {
  if (!/var\(/i.test(value)) return value;
  if (depth > 8) return null;
  let failed = false;
  const resolved = value.replace(/var\(\s*(--[\w-]+)\s*(?:,\s*([^()]*))?\)/gi, (_all, name: string, fallback: string | undefined) => {
    const found = maps[mode].get(name) ?? maps.light.get(name);
    if (found) {
      const inner = resolveVars(found.value, mode, maps, depth + 1);
      if (inner !== null) return inner;
    }
    if (fallback !== undefined && fallback.trim()) return fallback.trim();
    failed = true;
    return "";
  });
  if (failed) return null;
  return /var\(/i.test(resolved) ? resolveVars(resolved, mode, maps, depth + 1) : resolved;
}

// ---------------------------------------------------------------------------------------------
// Naming.

function kindOf(label: string, value: string, hint: DesignTokenKind | undefined): DesignTokenKind | null {
  if (hint) return hint;
  if (COLOR_VALUE.test(value) || HSL_TRIPLE.test(value)) return "color";
  const lower = label.toLowerCase();
  if (/shadow/.test(lower) && /\d|none/.test(value)) return "shadow";
  if (/radius|rounded/.test(lower) && LENGTH.test(value)) return "radius";
  if (/font.*size|^text-|^fs-|-size$|^size-/.test(lower) && LENGTH.test(value)) return "type";
  if (/font|family|typeface/.test(lower) && /[a-z]/i.test(value) && !LENGTH.test(value) && !/^\d/.test(value)) return "font";
  if (/space|spacing|gap|pad|margin|^sp-/.test(lower) && LENGTH.test(value)) return "space";
  return null;
}

const FOREGROUND_LABEL = /(?:^|-)(?:fg|foreground|on)(?:-|$)/;
const EXACT_ROLE: Record<string, DesignTokenRole> = {
  bg: "background",
  background: "background",
  surface: "surface",
  card: "surface",
  fg: "text",
  foreground: "text",
  text: "text",
  "muted-foreground": "muted",
  accent: "accent",
  primary: "accent",
  brand: "accent",
  danger: "danger",
  error: "danger",
  destructive: "danger",
};

function exactRole(label: string): DesignTokenRole | undefined {
  return EXACT_ROLE[label];
}

function patternRole(label: string): DesignTokenRole | undefined {
  const foreground = FOREGROUND_LABEL.test(label);
  if (/danger|error|destructive|negative/.test(label)) return foreground ? undefined : "danger";
  if (/muted|subtle|dim|secondary-text|text-secondary|text-muted/.test(label)) return foreground || /text|secondary-text/.test(label) ? "muted" : undefined;
  if (foreground) return /^(?:fg|foreground|text)(?:-|$)|(?:^|-)(?:fg|foreground)$/.test(label) && !/card|popover|primary|accent|secondary/.test(label) ? "text" : undefined;
  if (/accent|primary|brand/.test(label)) return "accent";
  if (/surface|card|panel|popover|elevated/.test(label)) return "surface";
  if (/(?:^|-)(?:bg|background)(?:-|$)/.test(label)) return "background";
  if (/(?:^|-)(?:text|ink|body)(?:-|$)/.test(label)) return "text";
  return undefined;
}

function slug(value: string, limit = 40): string {
  return value
    .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
    .toLowerCase()
    .replace(/[^a-z0-9.]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, limit)
    .replace(/-+$/g, "");
}

function normalizeValue(value: string, kind: DesignTokenKind): string {
  const trimmed = value.replace(/\s*!important\s*$/i, "").replace(/\s+/g, " ").trim();
  return kind === "color" && HSL_TRIPLE.test(trimmed) ? `hsl(${trimmed})` : trimmed;
}

const KIND_PREFIX: Record<DesignTokenKind, string> = {
  color: "color",
  font: "font-family",
  type: "font-size",
  space: "space",
  radius: "radius",
  shadow: "shadow",
};

/** Strips the words the prefix already says: `--font-sans` -> `sans`. */
function trimLabel(label: string, kind: DesignTokenKind): string {
  const words: Record<DesignTokenKind, RegExp> = {
    color: /^(?:colou?rs?)-/,
    font: /^(?:font-?family|fonts?|family)-|-(?:font|family)$/g,
    type: /^(?:font-?size|text|fs|size)-|-size$/g,
    space: /^(?:spacing|space|sp)-/,
    radius: /^(?:border-?radius|radius|rounded)-|-radius$/g,
    shadow: /^(?:box-?shadow|shadow)-|-shadow$/g,
  };
  const trimmed = label.replace(words[kind], "");
  return trimmed || label;
}

function finalize(candidates: Candidate[], warnings: string[]): ExtractedDesignToken[] {
  interface Prepared extends Candidate {
    kind: DesignTokenKind;
    label: string;
  }
  const prepared: Prepared[] = [];
  let ignored = 0;
  for (const candidate of candidates) {
    const label = slug(candidate.label.replace(/^--/, ""), 60);
    const kind = kindOf(label, candidate.value.trim(), candidate.hint);
    if (!kind || !label) {
      ignored += 1;
      continue;
    }
    const value = normalizeValue(candidate.value, kind);
    if (!isSafeTokenValue(value)) {
      warnings.push(`${candidate.source.path}:${candidate.source.line}: skipped ${candidate.label} (value could load a resource or leave its declaration).`);
      continue;
    }
    prepared.push({ ...candidate, label, kind, value });
  }
  if (ignored > 0) warnings.push(`${ignored} value${ignored === 1 ? "" : "s"} could not be classified as a colour, font, size, space, radius or shadow and ${ignored === 1 ? "was" : "were"} ignored.`);

  const roles = new Map<Prepared, DesignTokenRole>();
  const taken: Record<DesignTokenMode, Set<DesignTokenRole>> = { light: new Set(), dark: new Set() };
  for (const sweep of [exactRole, patternRole]) {
    for (const item of prepared) {
      if (item.kind !== "color" || roles.has(item)) continue;
      const role = sweep(item.label);
      if (role && !taken[item.mode].has(role)) {
        taken[item.mode].add(role);
        roles.set(item, role);
      }
    }
  }

  const used = new Set<string>();
  const tokens: ExtractedDesignToken[] = [];
  for (const item of prepared) {
    const role = roles.get(item);
    const middle = role ?? (slug(trimLabel(item.label, item.kind)) || "default");
    const suffix = item.mode === "dark" ? "-dark" : "";
    const name = `${KIND_PREFIX[item.kind]}-${middle}`.slice(0, 64 - suffix.length).replace(/-+$/g, "") + suffix;
    if (used.has(name)) {
      warnings.push(`${item.source.path}:${item.source.line}: ${name} was already defined by an earlier source; this value was not used.`);
      continue;
    }
    used.add(name);
    tokens.push({ name, value: item.value, kind: item.kind, source: item.source, mode: item.mode, ...(role ? { role } : {}) });
  }
  if (tokens.length > DESIGN_SYSTEM_LIMITS.maxTokens) {
    warnings.push(`Found ${tokens.length} tokens; only the first ${DESIGN_SYSTEM_LIMITS.maxTokens} are kept.`);
    tokens.length = DESIGN_SYSTEM_LIMITS.maxTokens;
  }
  return tokens;
}

/**
 * Reads tokens from the given files. CSS variables come first (they are the authoritative values),
 * then SCSS `$variables`, then the Tailwind config, then JSON token files; the first definition of a
 * name wins. `findings` adds colours and fonts read from images, decks, palettes and design files.
 */
export function extractDesignTokens(files: ReadonlyArray<{ path: string; content: string }>, findings: readonly DesignSourceFinding[] = []): DesignExtraction {
  const warnings: string[] = [];
  const cssFiles = files.filter((file) => /\.(?:css|scss|sass|less)$/i.test(file.path));
  const maps: Record<DesignTokenMode, VarMap> = { light: new Map(), dark: new Map() };
  const parsed = cssFiles.map((file) => ({ file, declarations: parseCssDeclarations(file.content) }));
  for (const { declarations } of parsed) {
    for (const declaration of declarations) {
      if (!maps[declaration.mode].has(declaration.name)) maps[declaration.mode].set(declaration.name, { value: declaration.value, line: declaration.line });
    }
  }
  const candidates: Candidate[] = [];
  const resolveOrWarn = (path: string, line: number, label: string, value: string, mode: DesignTokenMode): string | null => {
    const resolved = resolveVars(value, mode, maps);
    if (resolved === null) warnings.push(`${path}:${line}: ${label} refers to a variable that is not defined in the scanned files; skipped.`);
    return resolved;
  };
  for (const { file, declarations } of parsed) {
    for (const declaration of declarations) {
      const value = resolveOrWarn(file.path, declaration.line, declaration.name, declaration.value, declaration.mode);
      if (value !== null) candidates.push({ label: declaration.name, value, mode: declaration.mode, source: { path: file.path, line: declaration.line } });
    }
  }
  // SCSS variables, and the same variables in each component stylesheet (rules keep `$name` replaced).
  const components: DesignComponentCandidate[] = [];
  for (const file of files) {
    if (!/\.(?:scss|sass|less)$/i.test(file.path)) continue;
    const { candidates: scss, variables } = scssCandidates(file.path, file.content, warnings);
    for (const candidate of scss) {
      const value = resolveOrWarn(candidate.source.path, candidate.source.line, candidate.label, candidate.value, candidate.mode);
      if (value !== null) candidates.push({ ...candidate, value });
    }
    components.push(...componentCandidates(file.path, file.content, variables));
  }
  for (const file of files) {
    if (!/\.css$/i.test(file.path)) continue;
    components.push(...componentCandidates(file.path, file.content, new Map()));
  }
  for (const file of files) {
    const name = file.path.split("/").pop() ?? "";
    if (/^tailwind\.config\.[cm]?[jt]s$/i.test(name)) {
      for (const candidate of tailwindCandidates(file.path, file.content, warnings)) {
        const value = resolveOrWarn(candidate.source.path, candidate.source.line, candidate.label, candidate.value, "light");
        if (value !== null) candidates.push({ ...candidate, value });
      }
    }
  }
  for (const file of files) {
    const name = file.path.split("/").pop() ?? "";
    if (/^(?:theme|tokens|design-tokens)\.json$/i.test(name) || /^(?:colors|colours|palette|swatches)\.json$/i.test(name) || /palette[^/]*\.json$/i.test(name)) candidates.push(...jsonCandidates(file.path, file.content, warnings));
  }
  // Colours and typefaces read from images, decks, palettes and design files: never code or theme files.
  for (const finding of findings) {
    const file = finding.path.split("/").pop() ?? "source";
    const dot = file.lastIndexOf(".");
    const stem = slug(dot > 0 ? `${file.slice(0, dot)}-${file.slice(dot + 1)}` : file, 30) || "source";
    finding.colors.forEach((color, index) => {
      const value = normalizeColorFinding(typeof color === "string" ? color : color.value);
      if (!value) return;
      const label = slug((typeof color === "string" ? undefined : color.label) ?? `${stem}-${index + 1}`, 40) || `${stem}-${index + 1}`;
      candidates.push({ label, value, hint: "color", mode: (typeof color === "string" ? undefined : color.mode) ?? "light", source: { path: finding.path, line: 1 } });
    });
    for (const font of finding.fonts ?? []) {
      const family = font.replace(/\s+/gu, " ").trim().slice(0, 80);
      if (!family) continue;
      candidates.push({ label: `${stem}-family-${family.split(/\s+/u)[0]!.toLowerCase()}`, value: /["']/u.test(family) ? family : `"${family}"`, hint: "font", mode: "light", source: { path: finding.path, line: 1 } });
    }
    if (finding.note) warnings.push(`${finding.path}: ${finding.note}`);
  }
  const tokens = finalize(candidates, warnings);
  if (tokens.length === 0) warnings.push("No design tokens were found in the scanned files.");
  return { tokens, components: dedupeComponents(components), warnings };
}

function normalizeColorFinding(value: string): string | null {
  const trimmed = value.trim();
  if (/^[0-9a-f]{6}$/iu.test(trimmed)) return `#${trimmed.toLowerCase()}`;
  if (/^[0-9a-f]{3}$/iu.test(trimmed)) return `#${trimmed.toLowerCase()}`;
  if (/^#[0-9a-f]{3,8}$/iu.test(trimmed) || /^(?:rgb|hsl)a?\([^)]*\)$/iu.test(trimmed)) return trimmed;
  return null;
}

function dedupeComponents(components: DesignComponentCandidate[]): DesignComponentCandidate[] {
  const seen = new Set<string>();
  const out: DesignComponentCandidate[] = [];
  for (const component of components) {
    if (seen.has(component.name)) continue;
    seen.add(component.name);
    out.push(component);
    if (out.length >= 40) break;
  }
  return out;
}

