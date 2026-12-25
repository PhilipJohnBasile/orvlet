// ============================================================
// LSP tools - language-server queries for agents (specs/lsp.md)
// ============================================================

import { z } from "zod";
import { contractInteger } from "../schema-integer.js";
import { lazyToolJsonSchema } from "./json-schema.js";

export const LSP_DIAGNOSTICS_TOOL_NAME = "lsp_diagnostics";
export const LSP_DEFINITION_TOOL_NAME = "lsp_definition";
export const LSP_REFERENCES_TOOL_NAME = "lsp_references";
export const LSP_HOVER_TOOL_NAME = "lsp_hover";
export const LSP_SYMBOLS_TOOL_NAME = "lsp_symbols";
export const LSP_RENAME_TOOL_NAME = "lsp_rename";
export const LSP_CODE_ACTIONS_TOOL_NAME = "lsp_code_actions";

export const LSP_TOOL_NAMES = [
  LSP_DIAGNOSTICS_TOOL_NAME,
  LSP_DEFINITION_TOOL_NAME,
  LSP_REFERENCES_TOOL_NAME,
  LSP_HOVER_TOOL_NAME,
  LSP_SYMBOLS_TOOL_NAME,
  LSP_RENAME_TOOL_NAME,
  LSP_CODE_ACTIONS_TOOL_NAME,
] as const;

export type LspToolName = (typeof LSP_TOOL_NAMES)[number];

const FILE_PATH_DESCRIPTION =
  "Absolute path of the source file, or a path relative to the working directory.";

const filePathField = z.string().min(1).describe(FILE_PATH_DESCRIPTION);

/** Position fields shared by definition, references, hover and rename. */
const positionFields = {
  file_path: filePathField,
  line: contractInteger().min(1).describe("1-based line number of the symbol."),
  character: contractInteger()
    .min(1)
    .optional()
    .describe("1-based column of the symbol on that line. Give this or `symbol`."),
  symbol: z
    .string()
    .min(1)
    .max(512)
    .optional()
    .describe(
      "The symbol's text as it appears on that line, used to find the column. Give this or `character`.",
    ),
  occurrence: contractInteger()
    .min(1)
    .max(1000)
    .optional()
    .describe("Which match of `symbol` on the line to use (1-based, default 1)."),
};

export const LspSeveritySchema = z.enum(["error", "warning", "information", "hint"]);
export type LspSeverity = z.infer<typeof LspSeveritySchema>;

export const LspDiagnosticsInputSchema = z
  .object({
    file_path: filePathField
      .optional()
      .describe(
        "File to check. Omit to list diagnostics already reported for this workspace by running language servers.",
      ),
    min_severity: LspSeveritySchema.optional().describe(
      "Lowest severity to include (default: hint, i.e. everything).",
    ),
    limit: contractInteger().min(1).max(200).optional().describe("Maximum diagnostics (default 50)."),
    timeout_ms: contractInteger()
      .min(100)
      .max(15_000)
      .optional()
      .describe("How long to wait for the file's diagnostics (default 4000)."),
  })
  .strict();
export type LspDiagnosticsInput = z.infer<typeof LspDiagnosticsInputSchema>;

export const LspDefinitionInputSchema = z.object(positionFields).strict();
export type LspDefinitionInput = z.infer<typeof LspDefinitionInputSchema>;

export const LspReferencesInputSchema = z
  .object({
    ...positionFields,
    include_declaration: z
      .boolean()
      .optional()
      .describe("Include the declaration itself (default true)."),
    limit: contractInteger().min(1).max(500).optional().describe("Maximum references (default 100)."),
  })
  .strict();
export type LspReferencesInput = z.infer<typeof LspReferencesInputSchema>;

export const LspHoverInputSchema = z.object(positionFields).strict();
export type LspHoverInput = z.infer<typeof LspHoverInputSchema>;

export const LspSymbolsInputSchema = z
  .object({
    file_path: filePathField
      .optional()
      .describe("File whose symbols to list, or whose language server to search with `query`."),
    query: z
      .string()
      .max(256)
      .optional()
      .describe("Search workspace symbols by name. Omit to list the symbols of `file_path`."),
  })
  .strict();
export type LspSymbolsInput = z.infer<typeof LspSymbolsInputSchema>;

export const LspRenameInputSchema = z
  .object({
    ...positionFields,
    new_name: z.string().min(1).max(512).describe("The new name for the symbol."),
  })
  .strict();
export type LspRenameInput = z.infer<typeof LspRenameInputSchema>;

export const LspCodeActionKindSchema = z.enum(["quickfix", "refactor", "source"]);

export const LspCodeActionsInputSchema = z
  .object({
    ...positionFields,
    end_line: contractInteger().min(1).optional().describe("1-based last line of a range (default: the position's line)."),
    end_character: contractInteger()
      .min(1)
      .optional()
      .describe("1-based column where the range ends on end_line (default: the position itself)."),
    kind: LspCodeActionKindSchema.optional().describe("Only quick fixes, refactorings or source actions."),
    apply: contractInteger()
      .min(1)
      .max(50)
      .optional()
      .describe("Number of an action from the list to return as Edit tool calls. Nothing is written either way."),
  })
  .strict();
export type LspCodeActionsInput = z.infer<typeof LspCodeActionsInputSchema>;

export const LspDiagnosticsInputJsonSchema = lazyToolJsonSchema(LspDiagnosticsInputSchema);
export const LspDefinitionInputJsonSchema = lazyToolJsonSchema(LspDefinitionInputSchema);
export const LspReferencesInputJsonSchema = lazyToolJsonSchema(LspReferencesInputSchema);
export const LspHoverInputJsonSchema = lazyToolJsonSchema(LspHoverInputSchema);
export const LspSymbolsInputJsonSchema = lazyToolJsonSchema(LspSymbolsInputSchema);
export const LspRenameInputJsonSchema = lazyToolJsonSchema(LspRenameInputSchema);
export const LspCodeActionsInputJsonSchema = lazyToolJsonSchema(LspCodeActionsInputSchema);

// -----------------------------------------------
// Output (shared by every LSP tool)
// -----------------------------------------------

/**
 * `ok`: the server answered. `no_server`: nothing handles the file (the message says what to
 * install). `unsupported`: the server lacks the capability. `untrusted`: the folder is not trusted,
 * so no server is started (servers run project code). `failed`: start, crash or timeout.
 * Only `ok` carries results; every status is a successful tool result for the model.
 */
export const LspToolStatusSchema = z.enum(["ok", "no_server", "unsupported", "untrusted", "failed"]);
export type LspToolStatus = z.infer<typeof LspToolStatusSchema>;

export const LspEditProposalOutputSchema = z
  .object({
    file_path: z.string(),
    old_string: z.string(),
    new_string: z.string(),
  })
  .strict();
export type LspEditProposalOutput = z.infer<typeof LspEditProposalOutputSchema>;

export const LspToolOutputSchema = z
  .object({
    status: LspToolStatusSchema,
    server: z.string().optional(),
    /** Model-visible text: the formatted results or the reason there are none. */
    text: z.string(),
    itemCount: contractInteger().nonnegative(),
    truncated: z.boolean(),
    /** lsp_rename and lsp_code_actions (with apply): Edit tool calls. Never applied by the tool. */
    edits: z.array(LspEditProposalOutputSchema).optional(),
  })
  .strict();
export type LspToolOutput = z.infer<typeof LspToolOutputSchema>;

export const LspToolOutputJsonSchema = lazyToolJsonSchema(LspToolOutputSchema);
