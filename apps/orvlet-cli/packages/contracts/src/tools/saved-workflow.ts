// ============================================================
// Saved workflows - shared definitions preserved by dwf
// ============================================================
//
// This module **only** declares what a saved workflow is: the legal name form, the document point, the parameter declaration and
// Three methods (SaveWorkflow to write, ListSavedWorkflows to read, CreateWorkflow using `saved`
// They all live in the contract core and are also drawn from here on the store side schema — the metadata shape is defined once on the writing side and the reading side
// The symptom evolved: a workflow that was "just saved" is not listed out, and that is the hardest kind of regression to catch with one-sided tests.

import { z } from "zod";

/**
 * Saved file extension name: `.dwf.ts` rather than `.ts` — the editor treats it as TypeScript (frontmatter is a comment,
 * which is legal syntax), and the `.dwf` part lets scanning work without opening the file and separates it from project source code.
 */
export const SAVED_WORKFLOW_FILE_EXTENSION = ".dwf.ts";

/** The repository directory for the project field (relative to the session work directory). */
export const SAVED_WORKFLOW_PROJECT_DIR = ".orvlet/workflows";

/**
 * The draft directory (relative to the session work directory). The script file the model edits in place between two submissions lives here, in
 * `.orvlet/workflows/` (user-saved definitions)'s sibling directory, machine-owned, self-contained via `.gitignore: *`.
 */
export const WORKFLOW_DRAFTS_DIR = ".orvlet/workflow-drafts";

/**
 * The storage directory of the overall area of action (relative agent Home Catalog of the process) `~/.orvlet/workflows/<name>.dwf.ts`
 * — and legacy workflow the user of the tool is rooted in the same place, visible for all the projects.
 */
export const SAVED_WORKFLOW_GLOBAL_DIR = ".orvlet/workflows";

/**
 * The legal form of the name. with the old `Workflow` the tool’s analyzer is the same mode (script-workflow-tool-port.ts) —
 * The name should be used as the document name, so the leak,`..`, The emptiness is not permitted: this rule**It is**the path through the defensive line,
 * Not a style preference.
 */
export const SAVED_WORKFLOW_NAME_PATTERN = /^[A-Za-z0-9_.-]+$/u;

/** The name length limit. the file name should be created on all platforms, 64 Far from any PATH_MAX In addition, it is described enough. */
export const SAVED_WORKFLOW_MAX_NAME_CHARS = 64;

/**
 * The area of action. two categories:`project` Fall in the project `.orvlet/workflows/`, Only in that project`global`
 * falling `~/.orvlet/workflows/`(agent The process’s home directory), visible for all the projects. a file’s role field is pushed by the directory where it is located, frontmatter not existed.
 */
export const SAVED_WORKFLOW_SCOPES = ["project", "global"] as const;

export const SavedWorkflowScopeSchema = z.enum(SAVED_WORKFLOW_SCOPES);

export type SavedWorkflowScope = z.infer<typeof SavedWorkflowScopeSchema>;

/**
 * Hidden facts: The other file has the same name defined. Save the time calculated for confirmation window display.
 * `hides_global`: This time it is a project archive, it will cover the same name in this project;
 * `hidden_by_project`: This time it is stored in the general archive, the project has already the same name project archive will cover it.
 */
export const SAVED_WORKFLOW_SHADOWING = ["hides_global", "hidden_by_project"] as const;

export const SavedWorkflowShadowingSchema = z.enum(SAVED_WORKFLOW_SHADOWING);

export type SavedWorkflowShadowing = z.infer<typeof SavedWorkflowShadowingSchema>;

/**
 * Parameter type dictionary table. Three source languages plus one `json`; the source language can be tested and found "wrong", while `json` states it clearly.
 * "Get everything here"; therefore `no-examination` and `no-Examination` are two different things in the statement, not the same hole.
 */
export const SAVED_WORKFLOW_ARG_TYPES = ["string", "number", "boolean", "json"] as const;

export const SavedWorkflowArgTypeSchema = z.enum(SAVED_WORKFLOW_ARG_TYPES);

export type SavedWorkflowArgType = z.infer<typeof SavedWorkflowArgTypeSchema>;

export const SavedWorkflowArgDeclarationSchema = z
  .object({
    type: SavedWorkflowArgTypeSchema.describe(
      'Value type. "json" accepts any JSON value without further checking.',
    ),
    description: z
      .string()
      .optional()
      .describe("What this argument means, for whoever calls the workflow later."),
    required: z
      .boolean()
      .optional()
      .describe("When true the workflow cannot run without this argument."),
    // `default` intentionally is unknown Not by `type` Differentiate combination: the type of default value is accurate by
    // validateWorkflowArgs in**Apply the default value**Go the same test with the input value, one rule rather than two.
    default: z.unknown().optional().describe("Value used when the caller omits this argument."),
  })
  .strict();

export type SavedWorkflowArgDeclaration = z.infer<typeof SavedWorkflowArgDeclarationSchema>;

export const SavedWorkflowArgsDeclarationSchema = z.record(z.string(), SavedWorkflowArgDeclarationSchema);

export type SavedWorkflowArgsDeclaration = z.infer<typeof SavedWorkflowArgsDeclarationSchema>;

/**
 * The frontmatter fields. `.strict()` makes a "wrong key" a visible invalid error, rather than
 * a field that is silently dropped — the saved file is managed by the user, so errors must be surfaced.
 */
export const SavedWorkflowMetaSchema = z
  .object({
    description: z.string().min(1),
    whenToUse: z.string().min(1).optional(),
    args: SavedWorkflowArgsDeclarationSchema.optional(),
  })
  .strict();

export type SavedWorkflowMeta = z.infer<typeof SavedWorkflowMetaSchema>;

/** One line in the list: metadata + the point,**Not written in script**(It is not to read). */
export const SavedWorkflowEntrySchema = z
  .object({
    name: z.string().min(1),
    description: z.string(),
    whenToUse: z.string().optional(),
    args: SavedWorkflowArgsDeclarationSchema.optional(),
    scope: SavedWorkflowScopeSchema,
    path: z.string().min(1),
  })
  .strict();

export type SavedWorkflowEntry = z.infer<typeof SavedWorkflowEntrySchema>;

/**
 * A file that exists but cannot be read**Not because of a bad document**: The user has changed one frontmatter
 * The time, the rest workflow It must be available as usual, and that bad file must be named the name, otherwise it will just disappear.
 */
export const SavedWorkflowInvalidEntrySchema = z
  .object({
    path: z.string().min(1),
    reason: z.string().min(1),
  })
  .strict();

export type SavedWorkflowInvalidEntry = z.infer<typeof SavedWorkflowInvalidEntrySchema>;

/** Is the name available as a file name (i.e. whether it is possible to refer to a saved name) workflow). */
export function isValidSavedWorkflowName(name: string): boolean {
  if (name.length === 0 || name.length > SAVED_WORKFLOW_MAX_NAME_CHARS) return false;
  if (!SAVED_WORKFLOW_NAME_PATTERN.test(name)) return false;
  // `.` and `..` Passing the above character set check is the directory item, not the name.
  return name.replaceAll(".", "").length > 0;
}
