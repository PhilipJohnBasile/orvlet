import { z } from "zod";
import { contractUtcDateTime } from "../schema-string.js";
export const SHELL_CHANGE_DISCOVERY_MAX_FILES = 200;
export const SHELL_CHANGE_DIFF_MAX_PATCH_CHARS = 8192;
export const shellChangeKindSchema = z.enum(["added", "modified", "deleted", "replaced", "reverted"]);
/** specs/shell-command-diffs.md, "Automatic changed-file discovery" and "Automatic content diffs". */
export const shellChangeDiscoverySchema = z.object({
  status: z.enum(["ok", "unavailable"]),
  /** Absolute Git work-tree root; `files[].path` is relative to it. */
  root: z.string().min(1).max(4096).optional(),
  reason: z.string().max(512).optional(),
  files: z.array(z.object({
    path: z.string().min(1).max(4096),
    change: shellChangeKindSchema,
    /** Automatic bounded unified diff of a small text file (specs/shell-command-diffs.md). */
    patch: z.string().max(SHELL_CHANGE_DIFF_MAX_PATCH_CHARS).optional(),
    truncated: z.boolean().optional(),
    /** Why this path carries no diff (too large, binary, secret, denied, over the limit…). */
    diffUnavailable: z.string().max(256).optional(),
  }).strict()).max(SHELL_CHANGE_DISCOVERY_MAX_FILES),
  truncated: z.boolean().optional(),
}).strict();
export type ShellChangeDiscovery = z.infer<typeof shellChangeDiscoverySchema>;
/** Observational intervals do not establish exclusive command authorship. */
export const shellFileObservationsSchema = z.object({
  toolCallId: z.string().min(1).max(512),
  attribution: z.literal("observed_interval"),
  startedAt: contractUtcDateTime(),
  completedAt: contractUtcDateTime(),
  files: z.array(z.object({
    path: z.string().min(1).max(4096),
    status: z.enum(["changed", "unchanged", "unavailable"]),
    reason: z.string().max(512).optional(),
    patch: z.string().max(8192).optional(),
    truncated: z.boolean().optional(),
  }).strict()).max(8),
  /** Files that changed during the command (names from status metadata, bounded automatic diffs). */
  discovered: shellChangeDiscoverySchema.optional(),
}).strict();
export type ShellFileObservations = z.infer<typeof shellFileObservationsSchema>;
