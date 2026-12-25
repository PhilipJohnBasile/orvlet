// ============================================================
// SaveWorkflow Tool - Save a dwf screenshot along with metadata into a project.
// ============================================================

import { z } from "zod";
import { lazyToolJsonSchema } from "./json-schema.js";
import { CreateWorkflowDiagnosticSchema } from "./create-workflow.js";
import {
  SAVED_WORKFLOW_MAX_NAME_CHARS,
  SavedWorkflowArgsDeclarationSchema,
  SavedWorkflowScopeSchema,
  SavedWorkflowShadowingSchema,
} from "./saved-workflow.js";

export const SAVE_WORKFLOW_TOOL_NAME = "SaveWorkflow";

/**
 * "Source of the original text." Contrary to the description, the field is not called `path` because `path` is already the tool's **analysis fill point**
 * (the confirmation window and the UI are two names for the same field: one input, one output, and the model will only think of saving
 * the target source document input).
 */
export const SAVE_WORKFLOW_SOURCE_ERROR =
  "Provide exactly one script source: `script` for the body inline, or `script_path` for the file holding it (a draft, usually). Passing both, or neither, is ambiguous.";

/** The model takes the frontmatter screenshot showing a business failure as input. */
export const SAVE_WORKFLOW_SENTINEL_IN_SCRIPT_ERROR =
  "The `script` must be the workflow body only — it already starts with a `/* orvlet-workflow` metadata block. Pass the metadata through the `description` / `whenToUse` / `args` fields instead; the block is written for you.";

export const SaveWorkflowInputSchema = z
  .object({
    name: z
      .string()
      .min(1)
      .max(SAVED_WORKFLOW_MAX_NAME_CHARS)
      .describe(
        "File-safe identifier the workflow will be recalled by. Letters, digits, dot, dash and underscore only.",
      ),
    description: z
      .string()
      .min(1)
      .describe("One line saying what the workflow does. Shown wherever the workflow is listed."),
    whenToUse: z
      .string()
      .min(1)
      .optional()
      .describe("Optional guidance on the situations this workflow is the right answer to."),
    args: SavedWorkflowArgsDeclarationSchema.optional().describe(
      "Optional argument declarations. The script reads validated values off the `args` global.",
    ),
    script: z
      .string()
      .optional()
      .describe(
        "Full TypeScript workflow script written against the dynamic-workflow facade, exactly as CreateWorkflow takes it. Body only — do not include a metadata block. Provide this OR `script_path`, never both.",
      ),
    /**
     * The second source of the original text: a document that is already on disk,
     * usually the draft that has just run. The file carries data blocks and **blocks may be lost**—the metadata is computed from this field,
     * and the user approves those fields, not those in the file.
     */
    script_path: z
      .string()
      .min(1)
      .optional()
      .describe(
        "The file holding the script body, relative to the working directory or absolute — usually a draft a CreateWorkflow/AmendWorkflow result named. Provide this OR `script`, never both; it saves a working draft without re-emitting it. A `/* orvlet-workflow` block in that file is dropped: the metadata comes from this call's `description` / `whenToUse` / `args`.",
      ),
    // The scope of action **model** is not guessed by the system—no default values; it must be determined every time. Judgment neutrality: whether the script
    // Referenced in this repository? → project; No → global.
    scope: SavedWorkflowScopeSchema.describe(
      'Where the workflow is saved. "project" when the script references this repository\'s files, commands, conventions or directory layout; "global" when it depends on nothing in this project and should be available from every project (saved under ~/.orvlet/workflows). Decide every time; there is no default.',
    ),
    // —The following three fields are populated by `resolveInput`, not by the model—
    // They are **the facts the confirmation window must show**: which file is saved this time, whether it overwrites one, or whether another file is overwritten.
    // Not displayed on entry; there is no entry channel for each client version schema. The old table and
    // legacy v3 can also see the full content.
    /** File recovery: the document. */
    path: z.string().min(1).optional(),
    /** The target already exists; this time the confirmation is an **overwrite**. */
    overwrite: z.boolean().optional(),
    /** Analysis fill: another file is already defined with the same name (an overwrite fact for the confirmation window to display) = not the same name. */
    shadowing: SavedWorkflowShadowingSchema.optional(),
  })
  .strict();

export type SaveWorkflowInput = z.infer<typeof SaveWorkflowInputSchema>;

export const SaveWorkflowInputJsonSchema = lazyToolJsonSchema(SaveWorkflowInputSchema);

/**
 * The output and CreateWorkflow Diagnostic forms are shared schema: Two tools run**The same**Type of inspector,
 * Giving the model to see the diagnosis of different forms in two places will only teach it to write two sets of analysis.
 *
 * `overwritten` it only appears when the document is written — diagnosis-only the result is no "covered no" I can say, send one
 * `false` It will make the model think that the breakthrough is successful.
 */
export const SaveWorkflowOutputSchema = z
  .object({
    diagnostics: z.array(CreateWorkflowDiagnosticSchema),
    ok: z.boolean(),
    response: z.string(),
    name: z.string().min(1),
    scope: SavedWorkflowScopeSchema,
    /** The document is not written (not written)**should be**The place written so that the model can explain the errors clearly). */
    path: z.string().min(1),
    overwritten: z.boolean().optional(),
  })
  .strict();

export type SaveWorkflowOutput = z.infer<typeof SaveWorkflowOutputSchema>;

export const SaveWorkflowOutputJsonSchema = lazyToolJsonSchema(SaveWorkflowOutputSchema);
