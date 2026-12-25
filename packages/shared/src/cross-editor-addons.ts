/**
 * Cross-editor snippet translation (specs/cross-editor-compatibility.md). Pure: no I/O, no network.
 * VS Code/Cursor snippet files become Orvlet clips (keybindings live in cross-editor-keybindings.ts,
 * the bundled starter catalog in cross-editor-catalog.ts); a snippet using a construct clips cannot
 * express is reported, never approximated, and no clip is ever marked to run on insert.
 */
import type { ContextualClipInput } from "./contextualClips.js";
import {
  parseCrossEditorJson,
  type CrossEditorPiece,
  type CrossEditorProvenance,
} from "./cross-editor-translation.js";

export const CROSS_EDITOR_FILE_MAX_BYTES = 256 * 1024;
const MAX_SNIPPETS_PER_FILE = 200;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringField(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

export interface CrossEditorFileProvenanceInput {
  fileLabel?: string;
  publisher?: string;
  license?: string;
}

function provenanceOf(
  input: CrossEditorFileProvenanceInput,
  sourceName?: string,
): CrossEditorProvenance {
  return {
    ...(input.fileLabel ? { fileLabel: input.fileLabel } : {}),
    ...(input.publisher ? { publisher: input.publisher } : {}),
    ...(input.license ? { license: input.license } : {}),
    ...(sourceName ? { sourceName } : {}),
  };
}

// ------------------------------------------------------------ snippets -> clips

export interface CrossEditorSnippetsReport {
  provenance: CrossEditorProvenance;
  convertedNames: string[];
  unsupported: CrossEditorPiece[];
  notes: string[];
}

export interface CrossEditorSnippetsTranslation {
  clips: ContextualClipInput[];
  error?: string;
  report: CrossEditorSnippetsReport;
}

export interface VsCodeSnippetsInput extends CrossEditorFileProvenanceInput {
  /** The snippet file's language (from its name or the manifest), when a snippet declares no scope. */
  language?: string;
}

type BodyConversion =
  | { ok: true; content: string; droppedFinalTabstop: boolean }
  | { ok: false; construct: string };

/** Converts VS Code tabstops to clip placeholders; anything clips cannot express is refused. */
function convertSnippetBody(body: string): BodyConversion {
  let content = "";
  let droppedFinalTabstop = false;
  let index = 0;
  while (index < body.length) {
    const char = body[index]!;
    const next = body[index + 1] ?? "";
    if (char === "\\" && (next === "$" || next === "\\" || next === "}")) {
      content += next;
      index += 2;
      continue;
    }
    if (char !== "$") {
      content += char;
      index += 1;
      continue;
    }
    if (/[0-9]/u.test(next)) {
      let end = index + 1;
      while (end < body.length && /[0-9]/u.test(body[end]!)) end += 1;
      const tabstop = Number(body.slice(index + 1, end));
      if (tabstop === 0) droppedFinalTabstop = true;
      else content += `\${${tabstop}:}`;
      index = end;
      continue;
    }
    if (/[A-Za-z_]/u.test(next)) {
      let end = index + 1;
      while (end < body.length && /[A-Za-z0-9_]/u.test(body[end]!)) end += 1;
      return { ok: false, construct: `the variable $${body.slice(index + 1, end)}` };
    }
    if (next !== "{") {
      content += char;
      index += 1;
      continue;
    }
    const close = body.indexOf("}", index + 2);
    if (close < 0) return { ok: false, construct: "an unterminated ${…} placeholder" };
    const inner = body.slice(index + 2, close);
    const bareTabstop = /^(\d+)$/u.exec(inner);
    if (bareTabstop) {
      const tabstop = Number(bareTabstop[1]);
      if (tabstop === 0) droppedFinalTabstop = true;
      else content += `\${${tabstop}:}`;
      index = close + 1;
      continue;
    }
    const withDefault = /^(\d+):([\s\S]*)$/u.exec(inner);
    if (withDefault) {
      const tabstop = Number(withDefault[1]);
      const defaultText = withDefault[2] ?? "";
      if (tabstop === 0) return { ok: false, construct: "a default on the final tabstop $0" };
      if (defaultText.includes("$"))
        return { ok: false, construct: "a nested placeholder or variable in a default" };
      content += `\${${tabstop}:${defaultText}}`;
      index = close + 1;
      continue;
    }
    if (/^\d+\|/u.test(inner)) return { ok: false, construct: "a choice placeholder ${n|a,b|}" };
    if (/^\d+\//u.test(inner)) return { ok: false, construct: "a transform ${n/regex/format/}" };
    const variable = /^([A-Za-z_][A-Za-z0-9_]*)/u.exec(inner);
    if (variable) return { ok: false, construct: `the variable ${variable[1]}` };
    return { ok: false, construct: `the placeholder \${${inner.slice(0, 40)}}` };
  }
  return { ok: true, content, droppedFinalTabstop };
}

function snippetPrefixes(record: Record<string, unknown>): string[] {
  const prefix = record.prefix;
  if (typeof prefix === "string" && prefix.trim() !== "") return [prefix.trim()];
  if (Array.isArray(prefix))
    return prefix
      .filter((entry): entry is string => typeof entry === "string")
      .map((entry) => entry.trim())
      .filter((entry) => entry !== "");
  return [];
}

function snippetBodyText(record: Record<string, unknown>): string | undefined {
  const body = record.body;
  if (typeof body === "string") return body;
  if (Array.isArray(body) && body.every((line) => typeof line === "string")) return body.join("\n");
  return undefined;
}

/**
 * Converts a VS Code/Cursor snippet file into Orvlet clip inputs. Pure: stores and runs nothing;
 * every clip has `executeOnTerminalInsert: false`, and a snippet using a construct clips cannot
 * express is listed as unsupported while the rest of the file still converts.
 */
export function translateVsCodeSnippetsFile(
  text: string,
  input: VsCodeSnippetsInput = {},
): CrossEditorSnippetsTranslation {
  const report: CrossEditorSnippetsReport = {
    provenance: provenanceOf(input),
    convertedNames: [],
    unsupported: [],
    notes: [],
  };
  const fail = (error: string): CrossEditorSnippetsTranslation => ({ clips: [], error, report });
  if (new TextEncoder().encode(text).byteLength > CROSS_EDITOR_FILE_MAX_BYTES)
    return fail("The snippet file is larger than 256 KiB.");
  const parsed = parseCrossEditorJson(text);
  if (!parsed.ok)
    return fail("The snippet file is not valid JSON (comments and trailing commas are allowed).");
  if (!isRecord(parsed.value)) return fail("The snippet file is not a VS Code snippets object.");
  const entries = Object.entries(parsed.value);
  if (entries.length === 0) return fail("The snippet file declares no snippets.");
  const clips: ContextualClipInput[] = [];
  for (const [name, raw] of entries) {
    const unsupported = (detail: string): void => {
      report.unsupported.push({ kind: name, status: "unsupported", detail });
    };
    if (clips.length >= MAX_SNIPPETS_PER_FILE) {
      unsupported(`Not converted; one file converts at most ${MAX_SNIPPETS_PER_FILE} snippets.`);
      continue;
    }
    if (!isRecord(raw)) {
      unsupported("Not a snippet object with prefix and body; nothing was imported.");
      continue;
    }
    const bodyText = snippetBodyText(raw);
    if (bodyText === undefined || bodyText.trim() === "") {
      unsupported("The snippet declares no usable body text; nothing was imported.");
      continue;
    }
    const converted = convertSnippetBody(bodyText);
    if (!converted.ok) {
      unsupported(
        `Uses ${converted.construct}, which Orvlet clips cannot express; the snippet was skipped, not approximated.`,
      );
      continue;
    }
    if (converted.content.trim() === "") {
      unsupported(
        "The snippet body is empty once its tabstops are converted; nothing was imported.",
      );
      continue;
    }
    const prefixes = snippetPrefixes(raw);
    const scopedLanguages = (stringField(raw, "scope") ?? "")
      .split(",")
      .map((language) => language.trim())
      .filter((language) => language !== "");
    const language = scopedLanguages[0] ?? input.language?.trim() ?? undefined;
    if (prefixes.length > 1)
      report.notes.push(
        `"${name}" declares ${prefixes.length} prefixes; "${prefixes[0]}" became the clip trigger and the rest are not kept.`,
      );
    if (scopedLanguages.length > 1)
      report.notes.push(
        `"${name}" is scoped to ${scopedLanguages.join(", ")}; the clip keeps only ${scopedLanguages[0]}.`,
      );
    if (converted.droppedFinalTabstop)
      report.notes.push(
        `"${name}" ends with the final tabstop $0, which clips do not have; it was dropped.`,
      );
    clips.push({
      title: name,
      content: converted.content,
      scope: "editor",
      ...(language ? { language } : {}),
      ...(prefixes[0] ? { trigger: prefixes[0] } : {}),
      executeOnTerminalInsert: false,
    });
    report.convertedNames.push(name);
  }
  return { clips, report };
}
