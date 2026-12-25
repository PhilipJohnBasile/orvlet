// ============================================================
// Spec graph tool entries (specs/spec-graph.md)
// ============================================================

import {
  SPEC_CREATE_TOOL_NAME,
  SPEC_EDIT_FRONTMATTER_TOOL_NAME,
  SPEC_GET_TOOL_NAME,
  SPEC_GREP_TOOL_NAME,
  SPEC_SLICE_TOOL_NAME,
  SPEC_VALIDATE_TOOL_NAME,
  SPEC_LINK_REPAIR_TOOL_NAME,
  SpecLinkRepairInputJsonSchema,
  SpecLinkRepairInputSchema,
  SpecLinkRepairOutputJsonSchema,
  SpecLinkRepairOutputSchema,
  SpecCreateInputJsonSchema,
  SpecCreateInputSchema,
  SpecCreateOutputJsonSchema,
  SpecCreateOutputSchema,
  SpecEditFrontmatterInputJsonSchema,
  SpecEditFrontmatterInputSchema,
  SpecEditFrontmatterOutputJsonSchema,
  SpecEditFrontmatterOutputSchema,
  SpecGetInputJsonSchema,
  SpecGetInputSchema,
  SpecGetOutputJsonSchema,
  SpecGetOutputSchema,
  SpecGrepInputJsonSchema,
  SpecGrepInputSchema,
  SpecGrepOutputJsonSchema,
  SpecGrepOutputSchema,
  SpecSliceInputJsonSchema,
  SpecSliceInputSchema,
  SpecSliceOutputJsonSchema,
  SpecSliceOutputSchema,
  SpecValidateInputJsonSchema,
  SpecValidateInputSchema,
  SpecValidateOutputJsonSchema,
  SpecValidateOutputSchema,
} from "@orvlet/contracts";
import type { ToolEntry, ToolHandler } from "../types.js";
import {
  formatSpecGetModelContent,
  formatSpecGrepModelContent,
  formatSpecSliceModelContent,
  formatSpecValidateModelContent,
  formatSpecLinkRepairModelContent,
  specLinkRepairHandler,
  specGetHandler,
  specGrepHandler,
  specSliceHandler,
  specValidateHandler,
} from "./spec-graph-read.js";
import {
  formatSpecCreateModelContent,
  formatSpecEditFrontmatterModelContent,
  specCreateHandler,
  specEditFrontmatterHandler,
} from "./spec-graph-write.js";

const READ_TIMEOUT_MS = 60_000;
const READ_MODEL_BYTES = 64_000;
const WRITE_TIMEOUT_MS = 30_000;

type Schemas = Pick<
  ToolEntry,
  "inputSchema" | "outputSchema" | "runtimeInputSchema" | "runtimeOutputSchema" | "formatModelContent"
>;

function readEntry(name: string, capability: string, description: string, handler: ToolHandler, schemas: Schemas): ToolEntry {
  return {
    capability,
    metadata: {
      name,
      description,
      readOnly: true,
      destructive: false,
      concurrentSafe: true,
      timeoutMs: READ_TIMEOUT_MS,
      maxOutputBytes: READ_MODEL_BYTES,
      sideEffectScope: "none",
      riskLevel: "low",
      needsApproval: false,
    },
    handler,
    ...schemas,
    permission: {
      permission: "read",
      reason: `${name} only reads the markdown specs of this workspace`,
      riskLevel: "low",
      sideEffectScope: "none",
      needsApproval: false,
      patternSources: ["toolName"],
      alwaysAllowPatternSources: ["toolName"],
      denyPriority: "beforeAsk",
    },
    resultBudget: {
      maxInlineBytes: READ_MODEL_BYTES,
      maxModelBytes: READ_MODEL_BYTES,
      strategy: "truncate",
      preview: { maxBytes: READ_MODEL_BYTES, direction: "head" },
    },
    timeout: { kind: "timed", defaultMs: READ_TIMEOUT_MS, maxMs: READ_TIMEOUT_MS, allowCallOverride: false },
    cancellation: { supported: true, cleanup: "none", userVisibleMessage: `${name} was cancelled before it answered` },
    trace: { required: true, propagateToAdapters: false, recordInput: "summary", recordOutput: "summary" },
  };
}

function writeEntry(name: string, capability: string, description: string, handler: ToolHandler, schemas: Schemas): ToolEntry {
  return {
    capability,
    metadata: {
      name,
      description,
      readOnly: false,
      destructive: false,
      concurrentSafe: false,
      timeoutMs: WRITE_TIMEOUT_MS,
      maxOutputBytes: 100_000,
      sideEffectScope: "workspace",
      riskLevel: "medium",
      needsApproval: true,
    },
    handler,
    ...schemas,
    // The same permission as Write and Edit: the `edit` rules and the `file_path` path rules apply.
    permission: {
      permission: "edit",
      reason: `${name} changes a markdown spec file in the workspace`,
      riskLevel: "medium",
      sideEffectScope: "workspace",
      needsApproval: true,
      patternSources: ["path"],
      alwaysAllowPatternSources: ["path"],
      denyPriority: "beforeAsk",
    },
    resultBudget: {
      maxInlineBytes: 100_000,
      maxModelBytes: 100_000,
      strategy: "truncate",
      preview: { maxBytes: 100_000, direction: "head" },
    },
    timeout: { defaultMs: WRITE_TIMEOUT_MS, maxMs: WRITE_TIMEOUT_MS, allowCallOverride: false },
    cancellation: { supported: true, cleanup: "bestEffort", userVisibleMessage: `${name} was cancelled before the file operation completed` },
    trace: { required: true, propagateToAdapters: true, recordInput: "summary", recordOutput: "summary" },
  };
}

export const specGrepToolEntry = readEntry(
  SPEC_GREP_TOOL_NAME,
  "Search the text of this project's specs",
  "Searches the text of the project's markdown specs (files with id and type frontmatter, plus files under specs/ and SPEC.md files), optionally narrowed by type, tag, parent or dependsOn. Returns path:line: snippet.",
  specGrepHandler,
  { inputSchema: SpecGrepInputJsonSchema, outputSchema: SpecGrepOutputJsonSchema, runtimeInputSchema: SpecGrepInputSchema, runtimeOutputSchema: SpecGrepOutputSchema, formatModelContent: formatSpecGrepModelContent },
);

export const specGetToolEntry = readEntry(
  SPEC_GET_TOOL_NAME,
  "Read one spec's metadata and links",
  "Returns a spec's id, type, title, path, frontmatter, its resolved links (dangling ones are marked) and the specs that link to it. Read the body with Read using the path. Specs without frontmatter are marked implicit.",
  specGetHandler,
  { inputSchema: SpecGetInputJsonSchema, outputSchema: SpecGetOutputJsonSchema, runtimeInputSchema: SpecGetInputSchema, runtimeOutputSchema: SpecGetOutputSchema, formatModelContent: formatSpecGetModelContent },
);

export const specSliceToolEntry = readEntry(
  SPEC_SLICE_TOOL_NAME,
  "Walk a bounded part of the spec graph",
  "Returns a bounded slice of the spec graph around a root id: its subtree (children by parent links), its ancestors, or its neighbors along one link kind (parent, depends-on, references, implements), to a depth.",
  specSliceHandler,
  { inputSchema: SpecSliceInputJsonSchema, outputSchema: SpecSliceOutputJsonSchema, runtimeInputSchema: SpecSliceInputSchema, runtimeOutputSchema: SpecSliceOutputSchema, formatModelContent: formatSpecSliceModelContent },
);

export const specValidateToolEntry = readEntry(
  SPEC_VALIDATE_TOOL_NAME,
  "Validate the spec graph",
  "Reports dangling links, duplicate ids, parent cycles and lint findings (a frontmatter block missing id, type or title, an unresolved [[id]] link in a spec body, a bad id shape, an unknown status, a spec linking to itself) across the project's specs. Run it after structural changes.",
  specValidateHandler,
  { inputSchema: SpecValidateInputJsonSchema, outputSchema: SpecValidateOutputJsonSchema, runtimeInputSchema: SpecValidateInputSchema, runtimeOutputSchema: SpecValidateOutputSchema, formatModelContent: formatSpecValidateModelContent },
);

export const specLinkRepairToolEntry = readEntry(
  SPEC_LINK_REPAIR_TOOL_NAME,
  "List the links a spec rename would break",
  "Before renaming a spec's id, lists every inbound link (parent, depends-on, references, implements in frontmatter and [[id]] links in spec bodies) and the exact edits that would repair them. It changes nothing: apply the edits with SpecEditFrontmatter and Edit.",
  specLinkRepairHandler,
  { inputSchema: SpecLinkRepairInputJsonSchema, outputSchema: SpecLinkRepairOutputJsonSchema, runtimeInputSchema: SpecLinkRepairInputSchema, runtimeOutputSchema: SpecLinkRepairOutputSchema, formatModelContent: formatSpecLinkRepairModelContent },
);

export const specCreateToolEntry = writeEntry(
  SPEC_CREATE_TOOL_NAME,
  "Create a new spec file with scaffolded frontmatter",
  "Creates a new markdown spec with frontmatter (id, type, title, optional status and links) and heading stubs. Fails if the file exists, the id is in use, or the path is outside the workspace. Edit prose afterwards with Edit or Write.",
  specCreateHandler,
  { inputSchema: SpecCreateInputJsonSchema, outputSchema: SpecCreateOutputJsonSchema, runtimeInputSchema: SpecCreateInputSchema, runtimeOutputSchema: SpecCreateOutputSchema, formatModelContent: formatSpecCreateModelContent },
);

export const specEditFrontmatterToolEntry = writeEntry(
  SPEC_EDIT_FRONTMATTER_TOOL_NAME,
  "Edit a spec's frontmatter without touching its body",
  "Changes a spec's frontmatter only: set scalar fields, remove fields, add or remove list entries (depends-on, references, implements, covers, tags). Comments and unknown fields are kept and the body bytes are identical afterwards. The id cannot change. Prose is edited with Edit.",
  specEditFrontmatterHandler,
  { inputSchema: SpecEditFrontmatterInputJsonSchema, outputSchema: SpecEditFrontmatterOutputJsonSchema, runtimeInputSchema: SpecEditFrontmatterInputSchema, runtimeOutputSchema: SpecEditFrontmatterOutputSchema, formatModelContent: formatSpecEditFrontmatterModelContent },
);

export const specGraphToolEntries: readonly ToolEntry[] = [
  specGrepToolEntry,
  specGetToolEntry,
  specSliceToolEntry,
  specCreateToolEntry,
  specEditFrontmatterToolEntry,
  specValidateToolEntry,
  specLinkRepairToolEntry,
];
