// Design outline (specs/design-first-mode.md): the user's locked plan, parsed from Markdown or JSON.

export interface OutlineInterface {
  name: string;
  /** Canonical declared signature; undefined allows the name only. */
  signature?: string;
}

export interface OutlineModule {
  name: string;
  files: string[];
  actors: string[];
  interfaces: OutlineInterface[];
}

export interface DesignOutline {
  modules: OutlineModule[];
}

export type OutlineParseResult = { ok: true; outline: DesignOutline } | { ok: false; error: string };

const KIND_WORDS = /^(?:export\s+)?(?:default\s+)?(?:declare\s+)?/u;
const NAMED_KINDS = ["interface", "class", "type", "enum", "abstract class", "const", "let", "var"] as const;

export function canonicalSignature(text: string): string {
  return text
    .replace(/\s+/gu, " ")
    .replace(/\s*([(){}[\],:;<>=|&?])\s*/gu, "$1")
    .replace(/,(?=[)}\]])/gu, "")
    .replace(/;(?=\})/gu, "")
    .trim();
}

/** Name and optional pinned signature from one declaration such as `export function f(a: A): B`. */
export function parseDeclaration(raw: string): OutlineInterface | undefined {
  let text = raw.trim().replace(KIND_WORDS, "").replace(/[;{]\s*$/u, "").trim();
  let kind = "";
  const fn = /^(async\s+)?function\s*\*?\s*(.*)$/u.exec(text);
  if (fn) text = `${fn[1] ?? ""}${fn[2] ?? ""}`;
  else {
    for (const candidate of NAMED_KINDS) {
      if (text.startsWith(`${candidate} `)) {
        kind = candidate;
        text = text.slice(candidate.length + 1).trim();
        break;
      }
    }
  }
  const match = /^(?:async\s+)?([A-Za-z_$][\w$]*)/u.exec(text);
  if (!match) return undefined;
  const name = match[1]!;
  const rest = text.slice(match[0].length).trim();
  if (rest.length === 0) return { name };
  const signature = canonicalSignature(kind && kind !== "const" && kind !== "let" && kind !== "var" ? `${kind} ${text}` : text);
  return { name, signature };
}

function splitList(text: string): string[] {
  const spans = [...text.matchAll(/`([^`]+)`/gu)].map((match) => match[1]!.trim());
  const items = spans.length > 0 ? spans : text.split(",");
  return items.map((item) => item.trim()).filter((item) => item.length > 0);
}

export function parseMarkdownOutline(source: string): OutlineParseResult {
  const modules: OutlineModule[] = [];
  let current: OutlineModule | undefined;
  for (const line of source.split(/\r?\n/u)) {
    const heading = /^#{1,6}\s+Module:\s*(.+?)\s*$/iu.exec(line);
    if (heading) {
      current = { name: heading[1]!.replace(/`/gu, ""), files: [], actors: [], interfaces: [] };
      modules.push(current);
      continue;
    }
    if (!current) continue;
    const files = /^\s*Files:\s*(.*)$/iu.exec(line);
    if (files) {
      current.files.push(...splitList(files[1]!));
      continue;
    }
    const actors = /^\s*Actors:\s*(.*)$/iu.exec(line);
    if (actors) {
      current.actors.push(...splitList(actors[1]!));
      continue;
    }
    const bullet = /^\s*[-*+]\s+`([^`]+)`/u.exec(line);
    if (bullet) {
      const declaration = parseDeclaration(bullet[1]!);
      if (declaration) current.interfaces.push(declaration);
    }
  }
  return validateOutline({ modules });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringList(value: unknown): string[] | undefined {
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string" && item.trim())) return undefined;
  return value.map((item: string) => item.trim());
}

export function parseJsonOutline(source: string): OutlineParseResult {
  let data: unknown;
  try {
    data = JSON.parse(source);
  } catch (error) {
    return { ok: false, error: `The design outline is not valid JSON: ${(error as Error).message}` };
  }
  if (!isRecord(data) || !Array.isArray(data.modules)) return { ok: false, error: 'The design outline needs a "modules" array.' };
  const modules: OutlineModule[] = [];
  for (const [index, raw] of data.modules.entries()) {
    if (!isRecord(raw) || typeof raw.name !== "string" || !raw.name.trim()) return { ok: false, error: `Module ${index + 1} needs a "name".` };
    const files = stringList(raw.files);
    const actors = stringList(raw.actors);
    if (!files || !actors) return { ok: false, error: `Module "${raw.name}" has invalid "files" or "actors".` };
    const interfaces: OutlineInterface[] = [];
    for (const entry of Array.isArray(raw.interfaces) ? raw.interfaces : raw.interfaces === undefined ? [] : [null]) {
      if (!isRecord(entry) || typeof entry.name !== "string" || !entry.name.trim()) return { ok: false, error: `Module "${raw.name}" has an interface without a "name".` };
      if (entry.signature !== undefined && typeof entry.signature !== "string") return { ok: false, error: `Interface "${entry.name}" has a non-text "signature".` };
      const parsed = typeof entry.signature === "string" ? parseDeclaration(entry.signature) : undefined;
      interfaces.push({ name: entry.name.trim(), ...(parsed?.signature ? { signature: parsed.signature } : {}) });
    }
    modules.push({ name: raw.name.trim(), files, actors, interfaces });
  }
  return validateOutline({ modules });
}

function validateOutline(outline: DesignOutline): OutlineParseResult {
  if (outline.modules.length === 0) return { ok: false, error: "The design outline declares no modules." };
  const empty = outline.modules.find((module) => module.files.length === 0);
  if (empty) return { ok: false, error: `Module "${empty.name}" declares no files.` };
  return { ok: true, outline };
}

export function parseOutline(path: string, source: string): OutlineParseResult {
  return path.toLowerCase().endsWith(".json") ? parseJsonOutline(source) : parseMarkdownOutline(source);
}

function globToRegExp(pattern: string): RegExp {
  let source = "";
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index]!;
    if (char === "*" && pattern[index + 1] === "*") {
      source += ".*";
      index += pattern[index + 2] === "/" ? 2 : 1;
    } else if (char === "*") source += "[^/]*";
    else if (char === "?") source += "[^/]";
    else source += char.replace(/[.+^${}()|[\]\\]/gu, "\\$&");
  }
  return new RegExp(`^${source}$`, "u");
}

export function matchesOutlinePattern(pattern: string, relativePath: string): boolean {
  const normalized = pattern.replace(/\\/gu, "/").replace(/^\.\//u, "");
  if (normalized.endsWith("/")) return relativePath.startsWith(normalized);
  return globToRegExp(normalized).test(relativePath);
}

export function modulesForPath(outline: DesignOutline, relativePath: string): OutlineModule[] {
  return outline.modules.filter((module) => module.files.some((pattern) => matchesOutlinePattern(pattern, relativePath)));
}
