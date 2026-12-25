import { z } from "zod";
import { toToolJsonSchema } from "./json-schema.js";

// Living spec graph tools (specs/spec-graph.md): markdown specs with `id` and `type` frontmatter, and
// frontmatter-less files under specs/ or named SPEC.md, indexed as a graph the agent searches,
// reads, slices, creates, edits (frontmatter only) and validates.

export const SPEC_GREP_TOOL_NAME = "SpecGrep";
export const SPEC_GET_TOOL_NAME = "SpecGet";
export const SPEC_SLICE_TOOL_NAME = "SpecSlice";
export const SPEC_CREATE_TOOL_NAME = "SpecCreate";
export const SPEC_EDIT_FRONTMATTER_TOOL_NAME = "SpecEditFrontmatter";
export const SPEC_VALIDATE_TOOL_NAME = "SpecValidate";
export const SPEC_LINK_REPAIR_TOOL_NAME = "SpecLinkRepair";

export const SPEC_LINK_KINDS = ["parent", "depends-on", "references", "implements"] as const;

const idSchema = z.string().trim().min(1).max(300);
const textSchema = z.string().trim().min(1).max(500);
const pathSchema = z.string().trim().min(1).max(4_096);
const statusSchema = z.string().trim().min(1).max(40);
const idListSchema = z.array(idSchema).max(200);

const specOutputBase = {
  status: z.enum(["success", "failed"]),
  error: z.string().optional(),
};

const specNodeSchema = z
  .object({
    id: z.string(),
    type: z.string(),
    title: z.string().optional(),
    path: z.string(),
    implicit: z.boolean(),
    frontmatter: z.record(z.string(), z.union([z.string(), z.array(z.string())])),
  })
  .strict();

const specEdgeSchema = z
  .object({ from: z.string(), to: z.string(), kind: z.enum(SPEC_LINK_KINDS) })
  .strict();

// SpecGrep

export const SpecGrepInputSchema = z
  .object({
    pattern: textSchema.describe("Text (or regular expression when regex is true) to look for in spec files."),
    regex: z.boolean().optional(),
    ignoreCase: z.boolean().optional().describe("Defaults to true."),
    type: textSchema.optional().describe("Only specs of this frontmatter type."),
    tag: textSchema.optional(),
    parent: idSchema.optional().describe("Only specs whose parent is this id."),
    dependsOn: idSchema.optional().describe("Only specs that depend on this id."),
    limit: z.number().int().min(1).max(500).optional().describe("Maximum matches (default 200)."),
  })
  .strict();
export type SpecGrepInput = z.infer<typeof SpecGrepInputSchema>;
export const SpecGrepInputJsonSchema = toToolJsonSchema(SpecGrepInputSchema);

export const SpecGrepOutputSchema = z
  .object({
    ...specOutputBase,
    matches: z.array(z.object({ path: z.string(), line: z.number().int(), snippet: z.string() }).strict()),
    truncated: z.boolean(),
    indexedSpecs: z.number().int().nonnegative(),
  })
  .strict();
export type SpecGrepOutput = z.infer<typeof SpecGrepOutputSchema>;
export const SpecGrepOutputJsonSchema = toToolJsonSchema(SpecGrepOutputSchema);

// SpecGet

export const SpecGetInputSchema = z
  .object({ id: idSchema.describe("The spec id (for a file without frontmatter, its path under specs/ without .md).") })
  .strict();
export type SpecGetInput = z.infer<typeof SpecGetInputSchema>;
export const SpecGetInputJsonSchema = toToolJsonSchema(SpecGetInputSchema);

export const SpecGetOutputSchema = z
  .object({
    ...specOutputBase,
    node: specNodeSchema.optional(),
    links: z
      .array(z.object({ kind: z.enum(SPEC_LINK_KINDS), id: z.string(), resolved: z.boolean(), title: z.string().optional() }).strict())
      .optional(),
    linkedFrom: z.array(z.object({ kind: z.enum(SPEC_LINK_KINDS), id: z.string() }).strict()).optional(),
  })
  .strict();
export type SpecGetOutput = z.infer<typeof SpecGetOutputSchema>;
export const SpecGetOutputJsonSchema = toToolJsonSchema(SpecGetOutputSchema);

// SpecSlice

export const SpecSliceInputSchema = z
  .object({
    root: idSchema,
    direction: z
      .enum(["subtree", "ancestors", "neighbors"])
      .describe("subtree: children by parent links. ancestors: the parent chain. neighbors: nodes linked along one edge kind, in either direction."),
    depth: z.number().int().min(1).max(10).optional().describe("Default 1."),
    edge: z.enum(SPEC_LINK_KINDS).optional().describe("neighbors only; default depends-on."),
  })
  .strict();
export type SpecSliceInput = z.infer<typeof SpecSliceInputSchema>;
export const SpecSliceInputJsonSchema = toToolJsonSchema(SpecSliceInputSchema);

export const SpecSliceOutputSchema = z
  .object({
    ...specOutputBase,
    root: z.string(),
    direction: z.string(),
    nodes: z.array(specNodeSchema.omit({ frontmatter: true })),
    edges: z.array(specEdgeSchema),
    missing: z.array(z.string()),
    truncated: z.boolean(),
  })
  .strict();
export type SpecSliceOutput = z.infer<typeof SpecSliceOutputSchema>;
export const SpecSliceOutputJsonSchema = toToolJsonSchema(SpecSliceOutputSchema);

// SpecValidate

export const SpecValidateInputSchema = z.object({}).strict();
export type SpecValidateInput = z.infer<typeof SpecValidateInputSchema>;
export const SpecValidateInputJsonSchema = toToolJsonSchema(SpecValidateInputSchema);

export const SpecValidateOutputSchema = z
  .object({
    ...specOutputBase,
    valid: z.boolean(),
    nodes: z.number().int().nonnegative(),
    implicitNodes: z.number().int().nonnegative(),
    danglingLinks: z.array(z.object({ from: z.string(), fromPath: z.string(), kind: z.enum(SPEC_LINK_KINDS), target: z.string() }).strict()),
    duplicateIds: z.array(z.object({ id: z.string(), paths: z.array(z.string()) }).strict()),
    parentCycles: z.array(z.object({ ids: z.array(z.string()) }).strict()),
    /** Lint findings (specs/spec-lint.md): missing frontmatter fields, unresolved [[links]], shape rules. */
    lint: z
      .array(z.object({ rule: z.string(), path: z.string(), id: z.string().optional(), line: z.number().int().optional(), message: z.string() }).strict())
      .default([]),
    counts: z.object({ danglingLinks: z.number().int(), duplicateIds: z.number().int(), parentCycles: z.number().int(), lint: z.number().int().default(0) }).strict(),
    truncated: z.boolean(),
  })
  .strict();
export type SpecValidateOutput = z.infer<typeof SpecValidateOutputSchema>;
export const SpecValidateOutputJsonSchema = toToolJsonSchema(SpecValidateOutputSchema);

// SpecCreate (a write: asks like Write)

export const SpecCreateInputSchema = z
  .object({
    file_path: pathSchema.describe("Markdown file to create, relative to the workspace root (must end in .md and not exist)."),
    id: idSchema.describe("Unique slug for the new spec."),
    type: textSchema,
    title: textSchema,
    status: statusSchema.optional(),
    parent: idSchema.optional(),
    dependsOn: idListSchema.optional(),
    references: idListSchema.optional(),
    implements: idListSchema.optional(),
    covers: z.array(textSchema).max(200).optional(),
    tags: z.array(textSchema).max(100).optional(),
  })
  .strict();
export type SpecCreateInput = z.infer<typeof SpecCreateInputSchema>;
export const SpecCreateInputJsonSchema = toToolJsonSchema(SpecCreateInputSchema);

export const SpecCreateOutputSchema = z
  .object({
    ...specOutputBase,
    filePath: z.string().optional(),
    id: z.string().optional(),
    warnings: z.array(z.string()).optional(),
  })
  .strict();
export type SpecCreateOutput = z.infer<typeof SpecCreateOutputSchema>;
export const SpecCreateOutputJsonSchema = toToolJsonSchema(SpecCreateOutputSchema);

// SpecEditFrontmatter (a write: asks like Edit; the body bytes never change)

const listFieldEdit = z.record(z.string(), z.array(textSchema).max(200));

export const SpecEditFrontmatterInputSchema = z
  .object({
    file_path: pathSchema.describe("The spec file whose frontmatter changes, relative to the workspace root."),
    set: z.record(z.string(), z.string().max(2_000)).optional().describe("Scalar fields to set (title, type, status, parent, ...). The id cannot be changed."),
    remove: z.array(z.string().trim().min(1).max(100)).max(50).optional().describe("Fields to remove. id and type are protected."),
    addList: listFieldEdit.optional().describe("Values to add to list fields: depends-on, references, implements, covers, tags."),
    removeList: listFieldEdit.optional().describe("Values to remove from list fields."),
  })
  .strict();
export type SpecEditFrontmatterInput = z.infer<typeof SpecEditFrontmatterInputSchema>;
export const SpecEditFrontmatterInputJsonSchema = toToolJsonSchema(SpecEditFrontmatterInputSchema);

export const SpecEditFrontmatterOutputSchema = z
  .object({
    ...specOutputBase,
    filePath: z.string().optional(),
    id: z.string().optional(),
    changed: z.boolean().optional(),
    warnings: z.array(z.string()).optional(),
  })
  .strict();
export type SpecEditFrontmatterOutput = z.infer<typeof SpecEditFrontmatterOutputSchema>;
export const SpecEditFrontmatterOutputJsonSchema = toToolJsonSchema(SpecEditFrontmatterOutputSchema);

// SpecLinkRepair (read-only: lists what a rename of a spec id would break and the edits that repair it)

export const SpecLinkRepairInputSchema = z
  .object({
    id: idSchema.describe("The id of the spec that is being renamed."),
    newId: idSchema.describe("The id it will have."),
  })
  .strict();
export type SpecLinkRepairInput = z.infer<typeof SpecLinkRepairInputSchema>;
export const SpecLinkRepairInputJsonSchema = toToolJsonSchema(SpecLinkRepairInputSchema);

export const SpecLinkRepairOutputSchema = z
  .object({
    ...specOutputBase,
    id: z.string().optional(),
    newId: z.string().optional(),
    frontmatter: z
      .array(
        z
          .object({
            path: z.string(),
            kind: z.enum(SPEC_LINK_KINDS),
            edit: z
              .object({
                set: z.record(z.string(), z.string()).optional(),
                removeList: z.record(z.string(), z.array(z.string())).optional(),
                addList: z.record(z.string(), z.array(z.string())).optional(),
              })
              .strict(),
          })
          .strict(),
      )
      .default([]),
    wiki: z.array(z.object({ path: z.string(), lines: z.array(z.number().int()) }).strict()).default([]),
  })
  .strict();
export type SpecLinkRepairOutput = z.infer<typeof SpecLinkRepairOutputSchema>;
export const SpecLinkRepairOutputJsonSchema = toToolJsonSchema(SpecLinkRepairOutputSchema);
