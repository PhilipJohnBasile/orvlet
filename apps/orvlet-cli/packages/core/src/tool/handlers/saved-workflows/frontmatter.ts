// ============================================================
// Saved workflows - frontmatter codec
// ============================================================
//
// The form of document:
//
//     /* orvlet-workflow
//     description: ...
//     args:
//       pr: { type: string, required: true }
//     */
//     <plain dwf script>
//
// Why a **note block** rather than Markdown? That is why `---` is used. The file extension is `.dwf.ts`,
// Users will open it in the editor, or it may be hand-written directly. Block comments keep the whole file valid TypeScript, and preserve syntax highlighting,
// Compatibility and formatting all work as usual; a `---` on the first line of the document is parsed as a syntax error.
//
// body uses YAML rather than JSON: `yaml` is already a direct dependency of @orvlet/core (not a new dependency), and hand-editing
// a piece of YAML is far less error-prone than JSON with its quotes and commas — the reader of this document is a human.

import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { SavedWorkflowMetaSchema, type SavedWorkflowMeta } from "@orvlet/contracts";

/** The frontmatter opening marker must be the first line of the document's non-empty content. */
export const SAVED_WORKFLOW_SENTINEL = "/* orvlet-workflow";

/** The frontmatter end marker: a line consisting only of a comment block. */
const SAVED_WORKFLOW_TERMINATOR = "*/";

export type SavedWorkflowParseErrorReason =
  | "missing_frontmatter"
  | "unterminated_frontmatter"
  | "invalid_yaml"
  | "invalid_metadata";

export type SavedWorkflowParseResult =
  | {
      ok: true;
      meta: SavedWorkflowMeta;
      script: string;
      /**
       * The line count before the original body (leading blank lines) + start marker + YAML + diagnostics is defined by **the document** at report time;
       * add it as: `fileLine = bodyLine + bodyLineOffset`. The parser is the part after the closing line, so the two line numbers must differ by
       * this constant; letting each call site count on its own is the classic source of bugs like "the diagnostic line number doesn't match the file".
       */
      bodyLineOffset: number;
    }
  | { ok: false; reason: SavedWorkflowParseErrorReason; detail: string };

/**
 * Data + script → the document is the source of truth.
 *
 * The script's **trailing newline**: the re-read after saving must yield exactly the copy written by the author, otherwise the hash of the running script differs, and
 * what the user sees in the editor is not right (on restore, the comparison baseline is the script's original text).
 */
export function serializeSavedWorkflow(meta: SavedWorkflowMeta, script: string): string {
  // The key order is fixed (description → whenToUse → args), not the insertion order of the object literal: saving twice must yield
  // the same file byte for byte, otherwise every SaveWorkflow call creates a meaningless git diff.
  const body: Record<string, unknown> = { description: meta.description };
  if (meta.whenToUse !== undefined) body.whenToUse = meta.whenToUse;
  if (meta.args !== undefined) body.args = meta.args;

  // stringify escapes line breaks, so end the line directly after it.
  return `${SAVED_WORKFLOW_SENTINEL}\n${stringifyYaml(body)}${SAVED_WORKFLOW_TERMINATOR}\n${script}`;
}

/**
 * The original document → by data + The script.
 *
 * Four failures each have different names because they want to give users different advice: No frontmatter is"This is not a preserved
 * workflow", Not closed"You removed a line", YAML The bad is"The shortness is wrong", schema But is"The field name is wrong".
 * A total of "parse error" Three things are not helpful.
 */
export function parseSavedWorkflow(source: string): SavedWorkflowParseResult {
  const lines = source.split("\n");

  let start = 0;
  while (start < lines.length && lines[start]!.trim() === "") start += 1;
  if (start >= lines.length || lines[start]!.trim() !== SAVED_WORKFLOW_SENTINEL) {
    return {
      ok: false,
      reason: "missing_frontmatter",
      detail: `file does not start with the \`${SAVED_WORKFLOW_SENTINEL}\` metadata block`,
    };
  }

  let end = start + 1;
  while (end < lines.length && lines[end]!.trim() !== SAVED_WORKFLOW_TERMINATOR) end += 1;
  if (end >= lines.length) {
    return {
      ok: false,
      reason: "unterminated_frontmatter",
      detail: `metadata block is never closed with \`${SAVED_WORKFLOW_TERMINATOR}\``,
    };
  }

  const bodyText = lines.slice(start + 1, end).join("\n");
  // Everything after the end line is a script, the original is retained (the end line without change line document is also created: slice Give a group of empty numbers).
  const script = lines.slice(end + 1).join("\n");

  let body: unknown;
  try {
    body = parseYaml(bodyText);
  } catch (error) {
    return {
      ok: false,
      reason: "invalid_yaml",
      detail: error instanceof Error ? error.message : String(error),
    };
  }

  const parsed = SavedWorkflowMetaSchema.safeParse(body);
  if (!parsed.success) {
    return {
      ok: false,
      reason: "invalid_metadata",
      detail: parsed.error.issues
        .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
        .join("; "),
    };
  }

  // The original text begins with the next line of the end line, so it is right ahead `end + 1` and yeah.
  return { ok: true, meta: parsed.data, script, bodyLineOffset: end + 1 };
}
