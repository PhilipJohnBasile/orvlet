// ============================================================
// ast_grep / ast_edit — structural search and rewrite
// (specs/patch-and-structural-edit-tools.md)
// ============================================================

import { z } from "zod";
import { contractInteger } from "../schema-integer.js";
import { ApplyPatchFileChangeSchema, MultiFileCheckpointEntrySchema } from "./apply-patch.js";
import { lazyToolJsonSchema } from "./json-schema.js";

export const AST_GREP_TOOL_NAME = "ast_grep";
export const AST_EDIT_TOOL_NAME = "ast_edit";

/** Languages the bundled engine parses. */
export const STRUCTURAL_LANGUAGES = ["typescript", "tsx", "javascript", "html", "css"] as const;
export type StructuralLanguage = (typeof STRUCTURAL_LANGUAGES)[number];

/** File extensions searched for each language when `path` is a folder. */
export const STRUCTURAL_LANGUAGE_EXTENSIONS: Readonly<Record<StructuralLanguage, readonly string[]>> = {
  typescript: ["ts", "mts", "cts"],
  tsx: ["tsx"],
  javascript: ["js", "mjs", "cjs", "jsx"],
  html: ["html", "htm"],
  css: ["css"],
};

const languageField = z
  .enum(STRUCTURAL_LANGUAGES)
  .describe("Language of the files to search: typescript, tsx, javascript, html or css");
const pathField = z
  .string()
  .optional()
  .describe("File or folder to search (default: the working directory)");
const globField = z
  .string()
  .optional()
  .describe('Glob that narrows the files of a folder, relative to it (e.g. "src/**/*.ts")');

export const AstGrepInputSchema = z
  .object({
    pattern: z
      .string()
      .min(1)
      .describe("ast-grep pattern: code with $NAME for one node and $$$NAME for several, e.g. console.log($MSG)"),
    lang: languageField,
    path: pathField,
    glob: globField,
    max_results: contractInteger().min(1).max(200).optional().describe("Most matches to return (default 50)"),
  })
  .strict();
export type AstGrepInput = z.infer<typeof AstGrepInputSchema>;
export const AstGrepInputJsonSchema = lazyToolJsonSchema(AstGrepInputSchema);

export const StructuralMatchOutputSchema = z
  .object({
    file: z.string(),
    line: contractInteger().positive(),
    column: contractInteger().positive(),
    endLine: contractInteger().positive(),
    text: z.string(),
    metaVariables: z.record(z.string(), z.string()).optional(),
  })
  .strict();

export const AstGrepOutputSchema = z
  .object({
    matches: z.array(StructuralMatchOutputSchema),
    filesSearched: contractInteger().nonnegative(),
    truncated: z.boolean(),
    secretFilesSkipped: contractInteger().nonnegative(),
    unreadableFiles: contractInteger().nonnegative(),
  })
  .strict();
export type AstGrepOutput = z.infer<typeof AstGrepOutputSchema>;
export const AstGrepOutputJsonSchema = lazyToolJsonSchema(AstGrepOutputSchema);

export const AstEditInputSchema = z
  .object({
    pattern: z.string().min(1).describe("ast-grep pattern to find, e.g. oldName($$$ARGS)"),
    rewrite: z
      .string()
      .describe("Replacement code; $NAME and $$$NAME from the pattern are substituted, e.g. newName($$$ARGS)"),
    lang: languageField,
    path: pathField,
    glob: globField,
    apply: z
      .boolean()
      .optional()
      .describe("false (default): only show the diff. true: write the changes (asks like Edit)"),
  })
  .strict();
export type AstEditInput = z.infer<typeof AstEditInputSchema>;
export const AstEditInputJsonSchema = lazyToolJsonSchema(AstEditInputSchema);

export const AstEditOutputSchema = z
  .object({
    applied: z.boolean(),
    replacements: contractInteger().nonnegative(),
    files: z.array(ApplyPatchFileChangeSchema),
    summary: z.string(),
    secretFilesSkipped: contractInteger().nonnegative(),
    /** Present only when the changes were written: before/after content for undo and rewind. */
    checkpointFiles: z.array(MultiFileCheckpointEntrySchema).optional(),
  })
  .strict();
export type AstEditOutput = z.infer<typeof AstEditOutputSchema>;
export const AstEditOutputJsonSchema = lazyToolJsonSchema(AstEditOutputSchema);

/** One match in one source text. Indexes are UTF-16 offsets into the source string. */
export interface StructuralMatch {
  startIndex: number;
  endIndex: number;
  /** 1-based. */
  startLine: number;
  /** 1-based. */
  startColumn: number;
  /** 1-based. */
  endLine: number;
  text: string;
  /** `NAME` for `$NAME` and `$$$NAME` → the matched source text. */
  metaVariables: Record<string, string>;
}

/**
 * The structural search engine (adapters: @ast-grep/napi). Pure computation on a source string;
 * files are read and written by the tools through the FileSystemPort.
 */
export interface StructuralSearchPort {
  /** Diagnostic name and version, e.g. "ast-grep 0.45.3". */
  readonly engine: string;
  /** Throws an Error with a readable message when the pattern is invalid for the language. */
  findMatches(request: { language: StructuralLanguage; source: string; pattern: string }): StructuralMatch[];
}
