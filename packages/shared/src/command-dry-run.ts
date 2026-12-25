/**
 * Dry run of a shell command before approving it (specs/command-dry-run.md): the agent clones the
 * project with APFS clonefile, runs the command in the clone under the command sandbox with no
 * network, reports what changed and deletes the clone. Pure wire schemas.
 */
import { z } from "zod";
import { orvletWorkspaceRefSchema } from "./orvlet-protocol-legacy-types.js";

export const commandDryRunParamsSchema = z.strictObject({
  workspace: orvletWorkspaceRefSchema,
  command: z.string().min(1).max(64 * 1024),
  /** The command's working folder; mapped into the clone when inside the project. */
  cwd: z.string().min(1).max(4096).optional(),
});
export type CommandDryRunParams = z.infer<typeof commandDryRunParamsSchema>;

export const commandDryRunChangeSchema = z.strictObject({
  /** Relative to the project folder, with `/`. */
  path: z.string(),
  status: z.enum(["added", "modified", "deleted"]),
  /** Unified diff of a text file (at most 256 KB per file). */
  patch: z.string().optional(),
  binary: z.boolean().optional(),
});
export type CommandDryRunChange = z.infer<typeof commandDryRunChangeSchema>;

export const commandDryRunResultSchema = z.discriminatedUnion("ok", [
  z.strictObject({
    ok: z.literal(true),
    exitCode: z.number().int().nullable(),
    timedOut: z.boolean(),
    stdout: z.string(),
    stderr: z.string(),
    changes: z.array(commandDryRunChangeSchema),
    /** More files changed than are listed, or the tree was too large to compare completely. */
    truncated: z.boolean(),
  }),
  z.strictObject({ ok: z.literal(false), error: z.string() }),
]);
export type CommandDryRunResult = z.infer<typeof commandDryRunResultSchema>;
