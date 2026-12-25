/**
 * VS Code / Cursor language + TextMate grammar contributions → installable Orvlet grammar add-ons
 * (specs/cross-editor-compatibility.md, "Languages and TextMate grammars"). Pure: no I/O. A
 * grammar file (JSON, JSON with comments, or the XML property-list `.tmLanguage` form) is parsed as
 * data with a small reader — no DTD, no entities beyond the five predefined ones, nothing resolved
 * or fetched. Every declared language and grammar yields one report piece.
 */
import { parseCrossEditorJson, type CrossEditorPiece, type CrossEditorStatus } from "./cross-editor-translation.js";
import {
  EDITOR_GRAMMAR_MAX_BYTES,
  validateEditorAddon,
  type EditorAddonProvenance,
  type EditorGrammarAddon,
  type TextMateGrammarData,
} from "./editor-addons.js";

export const GRAMMAR_FILE_MAX_BYTES = 2 * 1024 * 1024;
const MAX_LANGUAGES = 50;

// ------------------------------------------------------------------ property-list reader

type PlistValue = string | number | boolean | PlistValue[] | { [key: string]: PlistValue };

function decodeXmlText(text: string): string | null {
  let failed = false;
  const decoded = text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/giu, (whole, body: string) => {
    if (body === "lt") return "<";
    if (body === "gt") return ">";
    if (body === "amp") return "&";
    if (body === "quot") return '"';
    if (body === "apos") return "'";
    const code = body.startsWith("#x") || body.startsWith("#X") ? Number.parseInt(body.slice(2), 16) : body.startsWith("#") ? Number(body.slice(1)) : Number.NaN;
    if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) {
      failed = true;
      return whole;
    }
    return String.fromCodePoint(code);
  });
  return failed ? null : decoded;
}

/**
 * Parses an XML property list (the `.tmLanguage` form) into plain data. Supports dict, array,
 * string, integer, real, true and false; anything else (data, date, DTD, entities) is refused.
 */
export function parsePlistXml(text: string): { ok: true; value: PlistValue } | { ok: false; error: string } {
  if (/<!ENTITY/iu.test(text)) return { ok: false, error: "The property list declares entities, which are not read." };
  const body = text
    .replace(/^﻿/u, "")
    .replace(/<\?xml[\s\S]*?\?>/u, "")
    .replace(/<!DOCTYPE[^>[]*>/iu, "")
    .replace(/<!--[\s\S]*?-->/gu, "");
  if (/<!DOCTYPE/iu.test(body)) return { ok: false, error: "The property list has an internal DTD, which is not read." };
  const tokenPattern = /<(\/?)([A-Za-z]+)(?:\s+[^<>]*?)?\s*(\/?)>|([^<]+)/gu;
  const tokens: { close: boolean; name?: string; selfClose: boolean; text?: string }[] = [];
  for (const match of body.matchAll(tokenPattern)) {
    if (match[4] !== undefined) {
      tokens.push({ close: false, selfClose: false, text: match[4] });
    } else {
      tokens.push({ close: match[1] === "/", name: match[2]!, selfClose: match[3] === "/" });
    }
  }
  if (body.replace(tokenPattern, "").trim() !== "")
    return { ok: false, error: "The property list contains markup this reader does not accept." };
  let index = 0;
  const skipSpace = () => {
    while (index < tokens.length && tokens[index]!.text !== undefined && tokens[index]!.text!.trim() === "") index += 1;
  };
  const readText = (tag: string): string | null => {
    let collected = "";
    while (index < tokens.length && tokens[index]!.text !== undefined) {
      collected += tokens[index]!.text;
      index += 1;
    }
    const closing = tokens[index];
    if (!closing || !closing.close || closing.name !== tag) return null;
    index += 1;
    return decodeXmlText(collected);
  };
  let depth = 0;
  const readValue = (): PlistValue | null => {
    skipSpace();
    const open = tokens[index];
    if (!open || open.close || !open.name) return null;
    index += 1;
    depth += 1;
    if (depth > 128) return null;
    try {
      if (open.selfClose) {
        if (open.name === "true") return true;
        if (open.name === "false") return false;
        if (open.name === "string") return "";
        if (open.name === "dict") return {};
        if (open.name === "array") return [];
        return null;
      }
      if (open.name === "string") return readText("string");
      if (open.name === "integer" || open.name === "real") {
        const raw = readText(open.name);
        const value = raw === null ? Number.NaN : Number(raw.trim());
        return Number.isFinite(value) ? value : null;
      }
      if (open.name === "true" || open.name === "false") {
        skipSpace();
        const closing = tokens[index];
        if (!closing?.close || closing.name !== open.name) return null;
        index += 1;
        return open.name === "true";
      }
      if (open.name === "array") {
        const items: PlistValue[] = [];
        for (;;) {
          skipSpace();
          const next = tokens[index];
          if (!next) return null;
          if (next.close && next.name === "array") {
            index += 1;
            return items;
          }
          const item = readValue();
          if (item === null) return null;
          items.push(item);
        }
      }
      if (open.name === "dict") {
        const record: { [key: string]: PlistValue } = {};
        for (;;) {
          skipSpace();
          const next = tokens[index];
          if (!next) return null;
          if (next.close && next.name === "dict") {
            index += 1;
            return record;
          }
          if (next.close || next.name !== "key") return null;
          index += 1;
          const key = next.selfClose ? "" : readText("key");
          if (key === null || key === "__proto__" || key === "constructor" || key === "prototype") return null;
          const value = readValue();
          if (value === null) return null;
          record[key] = value;
        }
      }
      return null;
    } finally {
      depth -= 1;
    }
  };
  skipSpace();
  const root = tokens[index];
  if (!root || root.name !== "plist" || root.close) return { ok: false, error: "The file is not an XML property list." };
  index += 1;
  const value = readValue();
  skipSpace();
  const end = tokens[index];
  if (value === null || !end || !end.close || end.name !== "plist")
    return { ok: false, error: "The property list could not be read (unsupported or malformed element)." };
  return { ok: true, value };
}

/** Parses one grammar file by its declared path: `.json` (with comments), `.tmLanguage`/`.plist` XML. */
export function parseTextMateGrammarFile(
  text: string,
  fileLabel: string,
): { ok: true; grammar: TextMateGrammarData } | { ok: false; error: string } {
  if (new TextEncoder().encode(text).byteLength > GRAMMAR_FILE_MAX_BYTES)
    return { ok: false, error: "The grammar file is larger than 2 MiB." };
  const lower = fileLabel.toLowerCase();
  let value: unknown;
  if (lower.endsWith(".json")) {
    const parsed = parseCrossEditorJson(text);
    if (!parsed.ok) return { ok: false, error: "The grammar file is not valid JSON." };
    value = parsed.value;
  } else if (lower.endsWith(".tmlanguage") || lower.endsWith(".plist") || lower.endsWith(".tmgrammar") || lower.endsWith(".xml")) {
    const parsed = parsePlistXml(text);
    if (!parsed.ok) return { ok: false, error: parsed.error };
    value = parsed.value;
  } else if (lower.endsWith(".yaml") || lower.endsWith(".yml")) {
    return { ok: false, error: "YAML grammar files are not read; only JSON and XML property-list grammars are." };
  } else {
    return { ok: false, error: "Unknown grammar file type; only JSON and XML property-list (.tmLanguage) grammars are read." };
  }
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return { ok: false, error: "The grammar is not an object." };
  const grammar = value as TextMateGrammarData;
  if (typeof grammar.scopeName !== "string") return { ok: false, error: "The grammar declares no scopeName." };
  if (new TextEncoder().encode(JSON.stringify(grammar)).byteLength > EDITOR_GRAMMAR_MAX_BYTES)
    return { ok: false, error: "The grammar is larger than 1 MiB once read." };
  return { ok: true, grammar };
}

/** External scopes a grammar includes (`include: "source.css"`), which are never fetched. */
export function externalGrammarIncludes(grammar: TextMateGrammarData): string[] {
  const own = typeof grammar.scopeName === "string" ? grammar.scopeName : "";
  const found = new Set<string>();
  const visit = (node: unknown, depth: number) => {
    if (depth > 64 || node === null || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const child of node) visit(child, depth + 1);
      return;
    }
    for (const [key, child] of Object.entries(node)) {
      if (key === "include" && typeof child === "string" && !child.startsWith("#") && child !== "$self" && child !== "$base") {
        const scope = child.split("#")[0]!;
        if (scope && scope !== own) found.add(scope);
      } else {
        visit(child, depth + 1);
      }
    }
  };
  visit(grammar, 0);
  return [...found].sort();
}

// ------------------------------------------------------------------ contributions → add-ons

export interface DeclaredLanguage {
  id: string;
  aliases: string[];
  extensions: string[];
  filenames: string[];
  /** The declared language-configuration file, if any (never read; reported). */
  configuration?: string;
}

export interface DeclaredGrammarFile {
  language?: string;
  scopeName?: string;
  path: string;
  injectTo?: string[];
  embeddedLanguages?: boolean;
  /** The file's text when the package contains it; absent when it was skipped (reason in `skipReason`). */
  text?: string;
  skipReason?: string;
}

export interface GrammarContributionTranslation {
  addons: EditorGrammarAddon[];
  pieces: CrossEditorPiece[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function strings(value: unknown, limit = 200): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string" && item.trim() !== "").map((item) => item.trim()).slice(0, limit)
    : [];
}

/** The `contributes.languages` a manifest declares, as plain data. Pure. */
export function readDeclaredLanguages(manifest: unknown): DeclaredLanguage[] {
  const contributes = isRecord(manifest) && isRecord(manifest.contributes) ? manifest.contributes : {};
  const declared = Array.isArray(contributes.languages) ? contributes.languages : [];
  const languages: DeclaredLanguage[] = [];
  for (const entry of declared.slice(0, MAX_LANGUAGES)) {
    if (!isRecord(entry) || typeof entry.id !== "string" || entry.id.trim() === "") continue;
    languages.push({
      id: entry.id.trim(),
      aliases: strings(entry.aliases),
      extensions: strings(entry.extensions).map((extension) => extension.toLowerCase()),
      filenames: strings(entry.filenames),
      ...(typeof entry.configuration === "string" ? { configuration: entry.configuration } : {}),
    });
  }
  return languages;
}

function sanitizeId(value: string): string {
  return value.replace(/[^A-Za-z0-9._:+-]/gu, "-").replace(/^[^A-Za-z0-9]+/u, "").slice(0, 190) || "grammar";
}

/**
 * Turns a package's declared languages and grammar files into grammar add-ons for review. One
 * add-on per grammar that names a declared language with file extensions or names; injection
 * grammars, grammars for languages without files, unreadable files and unsupported formats are
 * reported. Nothing is installed here.
 */
export function translateVsCodeGrammarContributions(input: {
  languages: readonly DeclaredLanguage[];
  grammars: readonly DeclaredGrammarFile[];
  provenance: EditorAddonProvenance;
}): GrammarContributionTranslation {
  const addons: EditorGrammarAddon[] = [];
  const pieces: CrossEditorPiece[] = [];
  const piece = (kind: string, status: CrossEditorStatus, detail: string, items?: string[]) =>
    pieces.push({ kind, status, detail, ...(items && items.length > 0 ? { items } : {}) });
  const languagesWithGrammar = new Set<string>();
  const byId = new Map(input.languages.map((language) => [language.id, language]));
  for (const declared of input.grammars) {
    const label = declared.scopeName ?? declared.path;
    if (declared.injectTo && declared.injectTo.length > 0) {
      piece(
        `grammar ${label}`,
        "unsupported",
        "An injection grammar adds rules inside other languages' grammars; Orvlet highlights each file with one grammar, so it is not installed.",
        declared.injectTo,
      );
      continue;
    }
    if (!declared.language) {
      piece(
        `grammar ${label}`,
        "metadata-only",
        "This grammar names no language, so no file uses it directly (it is only embedded by other grammars); listed only.",
      );
      continue;
    }
    const language = byId.get(declared.language);
    if (!language || (language.extensions.length === 0 && language.filenames.length === 0)) {
      piece(
        `grammar ${label}`,
        "metadata-only",
        `The language "${declared.language}" declares no file extensions or names in this package, so no file would use this grammar; listed only.`,
      );
      continue;
    }
    if (declared.text === undefined) {
      piece(`grammar ${label}`, "unsupported", declared.skipReason ?? "The grammar file was not read.");
      continue;
    }
    const parsed = parseTextMateGrammarFile(declared.text, declared.path);
    if (!parsed.ok) {
      piece(`grammar ${label}`, "unsupported", parsed.error);
      continue;
    }
    const scopeName = String(parsed.grammar.scopeName);
    const record = {
      kind: "grammar" as const,
      id: sanitizeId(`${input.provenance.packageId ?? input.provenance.fileLabel ?? "local"}:${scopeName}`),
      languageId: language.id,
      label: (language.aliases[0] ?? language.id).slice(0, 100),
      extensions: language.extensions,
      filenames: language.filenames,
      scopeName,
      grammar: parsed.grammar,
      provenance: input.provenance,
    };
    const validated = validateEditorAddon(record);
    if (!validated.ok || validated.addon.kind !== "grammar") {
      piece(`grammar ${label}`, "unsupported", validated.ok ? "Not a grammar." : validated.error);
      continue;
    }
    languagesWithGrammar.add(language.id);
    addons.push(validated.addon);
    const includes = externalGrammarIncludes(parsed.grammar);
    const notes = [
      `Highlights ${[...language.extensions, ...language.filenames].slice(0, 12).join(", ")} in the file editor with Orvlet's own syntax colors.`,
      "The grammar is data (rules and regular expressions); it runs in an isolated worker and nothing in it can run code.",
      includes.length > 0
        ? `It refers to other grammars (${includes.slice(0, 6).join(", ")}${includes.length > 6 ? ", …" : ""}) that are not installed with it; those regions stay plain text.`
        : undefined,
      typeof parsed.grammar.injections === "object" && parsed.grammar.injections !== null
        ? "Its own injection rules are kept; injections into other languages are not."
        : undefined,
      declared.embeddedLanguages ? "Its embeddedLanguages mapping is not used (no per-region language services)." : undefined,
    ].filter((note): note is string => Boolean(note));
    piece(`grammar ${label}`, "translatable", notes.join(" "), [language.id]);
  }
  for (const language of input.languages) {
    if (languagesWithGrammar.has(language.id)) {
      if (language.configuration)
        piece(
          `language-configuration ${language.id}`,
          "metadata-only",
          "Comment, bracket and indentation rules are not read; Orvlet's editor keeps its own editing behavior for this file type.",
        );
      continue;
    }
    piece(
      `language ${language.id}`,
      "metadata-only",
      "No readable grammar is declared for this language, so nothing is installed for it; listed only.",
      [...language.extensions, ...language.filenames].slice(0, 20),
    );
  }
  return { addons, pieces };
}
