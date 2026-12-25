/**
 * BibTeX parsing and local citation search for the LaTeX paper workspace
 * (specs/latex-paper-workspace.md). Pure: the caller reads the files.
 */

export interface BibEntry {
  key: string;
  type: string;
  /** Lowercase field name to its value with outer braces/quotes removed and macros expanded. */
  fields: Record<string, string>;
  file: string;
  line: number;
  column: number;
}

export interface BibParseError {
  file: string;
  line: number;
  column: number;
  message: string;
}

export interface BibParseResult {
  entries: BibEntry[];
  errors: BibParseError[];
}

const MONTHS: Record<string, string> = {
  jan: "January", feb: "February", mar: "March", apr: "April", may: "May", jun: "June",
  jul: "July", aug: "August", sep: "September", oct: "October", nov: "November", dec: "December",
};

export function lineColumnAt(text: string, offset: number): { line: number; column: number } {
  let line = 1;
  let lineStart = 0;
  for (let index = 0; index < offset && index < text.length; index += 1) {
    if (text.charCodeAt(index) === 10) {
      line += 1;
      lineStart = index + 1;
    }
  }
  return { line, column: offset - lineStart + 1 };
}

class BibReader {
  index = 0;
  constructor(readonly text: string) {}
  skipSpace(): void {
    while (this.index < this.text.length && /\s/u.test(this.text[this.index] as string)) this.index += 1;
  }
  peek(): string | undefined {
    return this.text[this.index];
  }
  readIdentifier(): string {
    const match = /^[^\s"#%'(),={}]+/u.exec(this.text.slice(this.index));
    if (!match) return "";
    this.index += match[0].length;
    return match[0];
  }
  /** Reads a balanced `{...}` group starting at `{`; returns its inner text. */
  readBraced(): string | undefined {
    if (this.peek() !== "{") return undefined;
    let depth = 0;
    const start = this.index + 1;
    for (; this.index < this.text.length; this.index += 1) {
      const char = this.text[this.index];
      if (char === "\\") {
        this.index += 1;
        continue;
      }
      if (char === "{") depth += 1;
      else if (char === "}") {
        depth -= 1;
        if (depth === 0) {
          this.index += 1;
          return this.text.slice(start, this.index - 1);
        }
      }
    }
    return undefined;
  }
  readQuoted(): string | undefined {
    if (this.peek() !== '"') return undefined;
    const start = this.index + 1;
    let depth = 0;
    for (this.index += 1; this.index < this.text.length; this.index += 1) {
      const char = this.text[this.index];
      if (char === "\\") {
        this.index += 1;
        continue;
      }
      if (char === "{") depth += 1;
      else if (char === "}") depth -= 1;
      else if (char === '"' && depth === 0) {
        this.index += 1;
        return this.text.slice(start, this.index - 1);
      }
    }
    return undefined;
  }
}

function readValue(reader: BibReader, macros: ReadonlyMap<string, string>): string | undefined {
  const parts: string[] = [];
  for (;;) {
    reader.skipSpace();
    const char = reader.peek();
    let part: string | undefined;
    if (char === "{") part = reader.readBraced();
    else if (char === '"') part = reader.readQuoted();
    else {
      const identifier = reader.readIdentifier();
      if (!identifier) return undefined;
      const lower = identifier.toLowerCase();
      part = /^\d+$/u.test(identifier) ? identifier : (macros.get(lower) ?? MONTHS[lower] ?? identifier);
    }
    if (part === undefined) return undefined;
    parts.push(part);
    reader.skipSpace();
    if (reader.peek() !== "#") break;
    reader.index += 1;
  }
  return parts.join("").replace(/\s+/gu, " ").trim();
}

/** Parses one `.bib` file. Entries with errors are skipped and reported; parsing resumes at the next `@`. */
export function parseBibtex(file: string, text: string, inheritedMacros?: ReadonlyMap<string, string>): BibParseResult {
  const entries: BibEntry[] = [];
  const errors: BibParseError[] = [];
  const macros = new Map(inheritedMacros ?? []);
  const reader = new BibReader(text);
  const fail = (offset: number, message: string) => {
    errors.push({ file, ...lineColumnAt(text, offset), message });
  };
  while (reader.index < text.length) {
    const at = text.indexOf("@", reader.index);
    if (at < 0) break;
    reader.index = at + 1;
    const type = reader.readIdentifier().toLowerCase();
    reader.skipSpace();
    const open = reader.peek();
    if (!type || (open !== "{" && open !== "(")) {
      fail(at, "Expected an entry type and an opening brace after @.");
      continue;
    }
    const close = open === "{" ? "}" : ")";
    reader.index += 1;
    if (type === "comment") {
      reader.index -= 1;
      if (open === "{") reader.readBraced();
      continue;
    }
    if (type === "preamble") {
      reader.index -= 1;
      if (open === "{") reader.readBraced();
      continue;
    }
    if (type === "string") {
      reader.skipSpace();
      const name = reader.readIdentifier().toLowerCase();
      reader.skipSpace();
      if (!name || reader.peek() !== "=") {
        fail(at, "Malformed @string definition.");
        continue;
      }
      reader.index += 1;
      const value = readValue(reader, macros);
      if (value === undefined) {
        fail(at, "Malformed @string value.");
        continue;
      }
      macros.set(name, value);
      reader.skipSpace();
      if (reader.peek() === close) reader.index += 1;
      continue;
    }
    reader.skipSpace();
    const key = reader.readIdentifier();
    reader.skipSpace();
    if (!key || reader.peek() !== ",") {
      fail(at, `Entry @${type} has no citation key followed by a comma.`);
      continue;
    }
    reader.index += 1;
    const fields: Record<string, string> = {};
    let ok = true;
    for (;;) {
      reader.skipSpace();
      if (reader.peek() === close) {
        reader.index += 1;
        break;
      }
      const fieldStart = reader.index;
      const name = reader.readIdentifier().toLowerCase();
      reader.skipSpace();
      if (!name || reader.peek() !== "=") {
        fail(fieldStart, `Entry ${key}: expected "field = value".`);
        ok = false;
        break;
      }
      reader.index += 1;
      const value = readValue(reader, macros);
      if (value === undefined) {
        fail(fieldStart, `Entry ${key}: field ${name} has an unterminated value.`);
        ok = false;
        break;
      }
      fields[name] = value;
      reader.skipSpace();
      if (reader.peek() === ",") {
        reader.index += 1;
        continue;
      }
      if (reader.peek() === close) {
        reader.index += 1;
        break;
      }
      fail(reader.index, `Entry ${key}: expected "," or "${close}" after field ${name}.`);
      ok = false;
      break;
    }
    if (ok) entries.push({ key, type, fields, file, ...lineColumnAt(text, at) });
  }
  return { entries, errors };
}

/** Removes TeX grouping and simple accents for display and search. */
export function plainBibText(value: string): string {
  return value
    .replace(/\\[`'^"~=.uvHcdbtk]\s*\{?([A-Za-z])\}?/gu, "$1")
    .replace(/\\(?:textit|textbf|emph|textrm|texttt)\s*\{([^{}]*)\}/gu, "$1")
    .replace(/\\&/gu, "&")
    .replace(/[{}]/gu, "")
    .replace(/~/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
}

/** Last names from a BibTeX `author` field ("Last, First and First Last"). */
export function bibAuthorLastNames(author: string | undefined): string[] {
  if (!author) return [];
  return plainBibText(author)
    .split(/\s+and\s+/u)
    .map((name) => {
      const trimmed = name.trim();
      if (trimmed.includes(",")) return trimmed.split(",")[0]?.trim() ?? "";
      const words = trimmed.split(/\s+/u);
      return words[words.length - 1] ?? "";
    })
    .filter((name) => name.length > 0 && name.toLowerCase() !== "others");
}

export interface CitationSearchResult {
  key: string;
  score: number;
  title: string;
  authors: string[];
  year: string;
  cite: string;
}

const words = (value: string) => plainBibText(value).toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);

/** Ranks local entries for a query (specs/latex-paper-workspace.md, "Citation search"). */
export function searchCitations(entries: readonly BibEntry[], query: string, limit = 10): CitationSearchResult[] {
  const tokens = query.toLowerCase().split(/[^\p{L}\p{N}:_-]+/u).filter(Boolean);
  if (tokens.length === 0) return [];
  const results: CitationSearchResult[] = [];
  for (const entry of entries) {
    const key = entry.key.toLowerCase();
    const authors = bibAuthorLastNames(entry.fields.author);
    const authorWords = new Set(authors.flatMap(words));
    const titleWords = new Set(words(entry.fields.title ?? ""));
    const venueWords = new Set(words([entry.fields.journal, entry.fields.booktitle, entry.fields.publisher].filter(Boolean).join(" ")));
    const year = entry.fields.year ?? "";
    let score = 0;
    let allMatched = true;
    for (const token of tokens) {
      let tokenScore = 0;
      if (key === token) tokenScore += 8;
      else if (key.startsWith(token)) tokenScore += 4;
      if (authorWords.has(token)) tokenScore += 3;
      if (titleWords.has(token)) tokenScore += 2;
      if (year === token) tokenScore += 2;
      if (venueWords.has(token)) tokenScore += 1;
      if (tokenScore === 0) allMatched = false;
      score += tokenScore;
    }
    if (!allMatched) continue;
    results.push({ key: entry.key, score, title: plainBibText(entry.fields.title ?? ""), authors, year, cite: `\\cite{${entry.key}}` });
  }
  results.sort((left, right) => right.score - left.score || (left.key < right.key ? -1 : left.key > right.key ? 1 : 0));
  return results.slice(0, Math.max(1, limit));
}
