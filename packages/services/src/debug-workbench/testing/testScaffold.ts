// Test scaffolds for new exported functions (specs/test-explorer.md, "Test scaffolds"). The source
// is read, never run; the test file is created or extended, never overwritten.
import { randomBytes } from "node:crypto";
import { lstat, open, readFile, rename, rm, stat } from "node:fs/promises";
import { basename, dirname, extname, join } from "node:path";

export interface ExportedFunction {
  name: string;
  params: Array<{ name: string; type?: string; optional: boolean }>;
  isDefault: boolean;
}

const SOURCE_EXTENSIONS = new Set([".js", ".mjs", ".cjs", ".ts", ".mts", ".cts"]);
const MAX_SOURCE_BYTES = 1024 * 1024;

/** Removes comments and string contents so declarations are found reliably. */
function blankNonCode(source: string): string {
  let out = "";
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index]!;
    const next = source[index + 1];
    if (char === "/" && next === "/") {
      // Keep offsets: the comment becomes spaces up to its line end.
      while (index < source.length && source[index] !== "\n") {
        out += " ";
        index += 1;
      }
      out += index < source.length ? "\n" : "";
      continue;
    }
    if (char === "/" && next === "*") {
      const end = source.indexOf("*/", index + 2);
      const stop = end === -1 ? source.length : end + 2;
      out += source.slice(index, stop).replace(/[^\n]/gu, " ");
      index = stop - 1;
      continue;
    }
    if (char === '"' || char === "'" || char === "`") {
      let end = index + 1;
      while (end < source.length && source[end] !== char) end += source[end] === "\\" ? 2 : 1;
      out += char + " ".repeat(Math.max(0, Math.min(end, source.length) - index - 1)) + (end < source.length ? char : "");
      index = end;
      continue;
    }
    out += char;
  }
  return out;
}

/** The text between the parenthesis at `open` and its match. */
function parenthesized(text: string, open: number): string | null {
  let depth = 0;
  for (let index = open; index < text.length; index += 1) {
    const char = text[index];
    if (char === "(" || char === "[" || char === "{" || char === "<") depth += 1;
    else if (char === ")" || char === "]" || char === "}" || (char === ">" && text[index - 1] !== "=")) {
      depth -= 1;
      if (depth === 0) return text.slice(open + 1, index);
    }
  }
  return null;
}

function splitTopLevel(text: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let current = "";
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]!;
    if ("([{<".includes(char)) depth += 1;
    else if (")]}".includes(char) || (char === ">" && text[index - 1] !== "=")) depth -= 1;
    if (char === "," && depth === 0) {
      parts.push(current);
      current = "";
    } else current += char;
  }
  if (current.trim()) parts.push(current);
  return parts;
}

function parseParams(list: string, original: string): ExportedFunction["params"] {
  return splitTopLevel(list).flatMap((raw, index) => {
    const text = raw.trim();
    if (!text) return [];
    const originalText = splitTopLevel(original)[index]?.trim() ?? text;
    const rest = text.startsWith("...");
    const withoutRest = rest ? text.slice(3) : text;
    const nameMatch = /^([A-Za-z_$][\w$]*)(\?)?/u.exec(withoutRest);
    const destructured = /^[{[]/u.test(withoutRest);
    const name = nameMatch ? nameMatch[1]! : destructured ? `arg${index + 1}` : `arg${index + 1}`;
    const colon = originalText.indexOf(":", destructured ? originalText.lastIndexOf(withoutRest.startsWith("{") ? "}" : "]") : 0);
    const equals = originalText.search(/=(?!>)/u);
    const typeEnd = equals > colon && equals !== -1 ? equals : originalText.length;
    const type = colon !== -1 ? originalText.slice(colon + 1, typeEnd).trim() : undefined;
    return [{ name: rest ? `...${name}` : name, ...(type ? { type } : {}), optional: Boolean(nameMatch?.[2]) || equals !== -1 }];
  });
}

/** Exported functions of a source text, in source order. */
export function exportedFunctions(source: string): ExportedFunction[] {
  const code = blankNonCode(source);
  const found: ExportedFunction[] = [];
  const add = (name: string, open: number, isDefault: boolean) => {
    if (found.some((entry) => entry.name === name)) return;
    const list = parenthesized(code, open);
    const original = parenthesized(source, open);
    found.push({ name, params: list === null ? [] : parseParams(list, original ?? list), isDefault });
  };
  const functionPattern = /\bexport\s+(default\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\s*\(/gu;
  for (let match = functionPattern.exec(code); match; match = functionPattern.exec(code)) {
    add(match[2]!, match.index + match[0].length - 1, Boolean(match[1]));
  }
  const constPattern = /\bexport\s+const\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s+)?(?:function\s*\*?\s*[\w$]*\s*)?(?:<[^>]*>\s*)?(\(|[A-Za-z_$][\w$]*\s*=>)/gu;
  for (let match = constPattern.exec(code); match; match = constPattern.exec(code)) {
    const name = match[1]!;
    if (match[2] === "(") add(name, match.index + match[0].length - 1, false);
    else if (!found.some((entry) => entry.name === name)) {
      found.push({ name, params: [{ name: match[2]!.replace(/\s*=>$/u, "").trim(), optional: false }], isDefault: false });
    }
  }
  return found;
}

/** Edge cases worth a test for one function (derived from its parameters). */
export function edgeCases(fn: ExportedFunction): string[] {
  const cases = ["returns the expected result for a typical input"];
  for (const param of fn.params) {
    const type = param.type?.replace(/\s+/gu, " ") ?? "";
    if (param.name.startsWith("...")) cases.push(`accepts no ${param.name.slice(3)} and many ${param.name.slice(3)}`);
    else if (/\[\]$|^Array</u.test(type) || /^readonly .*\[\]$/u.test(type)) cases.push(`handles an empty ${param.name} array`, `handles a ${param.name} array with one element`);
    else if (/\bnumber\b/u.test(type)) cases.push(`handles ${param.name} = 0`, `handles a negative ${param.name}`, `handles ${param.name} = NaN`);
    else if (/\bstring\b/u.test(type)) cases.push(`handles an empty ${param.name}`, `handles non-ASCII text in ${param.name}`);
    else if (/\bboolean\b/u.test(type)) cases.push(`handles ${param.name} = true and false`);
    if (param.optional && !param.name.startsWith("...")) cases.push(`works when ${param.name} is omitted`);
  }
  if (fn.params.length > 0 && fn.params.every((param) => !param.type)) cases.push("handles unusual inputs (empty, zero, missing values)");
  return [...new Set(cases)];
}

function block(fn: ExportedFunction): string {
  const lines = [
    `describe(${JSON.stringify(fn.name)}, () => {`,
    `  it("is an exported function", () => {`,
    `    assert.equal(typeof ${fn.name}, "function");`,
    `  });`,
    ...edgeCases(fn).map((text) => `  it.todo(${JSON.stringify(text)});`),
    `});`,
  ];
  return lines.join("\n");
}

function importLine(functions: readonly ExportedFunction[], specifier: string): string {
  const named = functions.filter((fn) => !fn.isDefault).map((fn) => fn.name);
  const defaultFn = functions.find((fn) => fn.isDefault);
  const parts = [defaultFn ? defaultFn.name : "", named.length > 0 ? `{ ${named.join(", ")} }` : ""].filter(Boolean);
  return `import ${parts.join(", ")} from ${JSON.stringify(specifier)};`;
}

export interface ScaffoldResult {
  testPath: string;
  created: boolean;
  added: string[];
}

/** Creates or extends `<name>.test.<ext>` next to `sourcePath` (already confined by the caller). */
export async function scaffoldTests(sourcePath: string): Promise<ScaffoldResult> {
  const extension = extname(sourcePath);
  if (!SOURCE_EXTENSIONS.has(extension)) throw new Error("Tests can be scaffolded for JavaScript and TypeScript files.");
  if (/\.test\.[cm]?[jt]s$|[-_]test\.[cm]?[jt]s$/u.test(sourcePath)) throw new Error("That file is already a test file.");
  const info = await stat(sourcePath);
  if (!info.isFile() || info.size > MAX_SOURCE_BYTES) throw new Error("The source file is too large to scan.");
  const functions = exportedFunctions(await readFile(sourcePath, "utf8"));
  if (functions.length === 0) throw new Error("The file exports no functions.");
  const stem = basename(sourcePath, extension);
  const testPath = join(dirname(sourcePath), `${stem}.test${extension}`);
  const specifier = `./${stem}${extension}`;
  // The test file is never a symbolic link, and only a missing file counts as missing
  // (specs/test-explorer.md, "Writing safely").
  let existing: string | null = null;
  const target = await lstat(testPath).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw new Error(`The test file ${basename(testPath)} cannot be checked: ${error.message}`);
  });
  if (target) {
    if (target.isSymbolicLink()) throw new Error(`The test file ${basename(testPath)} is a symbolic link; it is not changed.`);
    if (!target.isFile()) throw new Error(`${basename(testPath)} is not a file.`);
    try {
      existing = await readFile(testPath, "utf8");
    } catch (error) {
      throw new Error(`The test file ${basename(testPath)} cannot be read: ${(error as Error).message}`);
    }
  }
  const missing = existing === null ? functions : functions.filter((fn) => !new RegExp(`\\b${fn.name.replace(/\$/gu, "\\$")}\\b`, "u").test(existing!));
  if (missing.length === 0) return { testPath, created: false, added: [] };
  let text: string;
  if (existing === null) {
    text = [
      `// Test scaffold for ${basename(sourcePath)} created by Orvlet. Replace the to-do cases with real checks.`,
      `import { describe, it } from "node:test";`,
      `import assert from "node:assert/strict";`,
      importLine(missing, specifier),
      "",
      missing.map(block).join("\n\n"),
      "",
    ].join("\n");
  } else {
    const lines = existing.split("\n");
    let lastImport = -1;
    lines.forEach((line, index) => {
      if (/^import\s/u.test(line)) lastImport = index;
    });
    lines.splice(lastImport + 1, 0, importLine(missing, specifier));
    const hasDescribe = /\bdescribe\b/u.test(existing);
    const hasIt = /\bit\b/u.test(existing);
    const hasAssert = /\bassert\b/u.test(existing);
    const extraImports = [
      !hasDescribe || !hasIt ? `import { ${[!hasDescribe ? "describe" : "", !hasIt ? "it" : ""].filter(Boolean).join(", ")} } from "node:test";` : "",
      !hasAssert ? `import assert from "node:assert/strict";` : "",
    ].filter(Boolean);
    lines.splice(lastImport + 1, 0, ...extraImports);
    text = `${lines.join("\n").replace(/\n*$/u, "")}\n\n${missing.map(block).join("\n\n")}\n`;
  }
  // Exclusive creation of a random name in the same folder: a planted link is never followed.
  const temporary = join(dirname(testPath), `.${basename(testPath)}.${randomBytes(8).toString("hex")}.tmp`);
  const handle = await open(temporary, "wx", 0o644);
  try {
    await handle.writeFile(text, "utf8");
  } finally {
    await handle.close();
  }
  try {
    await rename(temporary, testPath);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
  return { testPath, created: existing === null, added: missing.map((fn) => fn.name) };
}
