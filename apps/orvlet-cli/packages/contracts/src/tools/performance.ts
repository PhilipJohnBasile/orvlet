import { z } from "zod";
import { contractInteger } from "../schema-integer.js";

export const ToolCommandStatusSchema = z.enum([
  "completed",
  "failed",
  "timed_out",
  "cancelled",
  "spawn_error",
  "backgrounded",
]);

export type ToolCommandStatus = z.infer<typeof ToolCommandStatusSchema>;

export const CommandExecutionTelemetrySchema = z
  .object({
    runMs: contractInteger().nonnegative().optional(),
    firstOutputMs: contractInteger().nonnegative().optional(),
    noOutputMs: contractInteger().nonnegative().optional(),
    exitCode: contractInteger().optional(),
    timedOut: z.boolean().optional(),
    outputBytes: contractInteger().nonnegative().optional(),
    category: z.string().max(64).optional(),
    /**
     * Only the public Registry executable file name or a fixed low-cardinality label is allowed; the raw command or parameters must not be placed.
     */
    name: z.string().max(128).optional(),
    count: contractInteger().nonnegative().optional(),
    status: ToolCommandStatusSchema,
    /**
     * Local diagnostic field; remote Trace Exporter must explicitly ignore it, so it does not become a high-cardinality dimension.
     */
    hash: z
      .string()
      .regex(/^[a-f0-9]{16}$/u)
      .optional(),
  })
  .strict();

export type CommandExecutionTelemetry = z.infer<typeof CommandExecutionTelemetrySchema>;

export const FileSystemExecutionTelemetrySchema = z
  .object({
    readMs: contractInteger().nonnegative().optional(),
    writeMs: contractInteger().nonnegative().optional(),
    fileCount: contractInteger().nonnegative().optional(),
    totalBytes: contractInteger().nonnegative().optional(),
    maxFileBytes: contractInteger().nonnegative().optional(),
    workspaceKind: z.enum(["local", "remote", "unknown"]).optional(),
  })
  .strict();

export type FileSystemExecutionTelemetry = z.infer<
  typeof FileSystemExecutionTelemetrySchema
>;

export const PatchExecutionTelemetrySchema = z
  .object({
    matchMs: contractInteger().nonnegative().optional(),
    hunkCount: contractInteger().nonnegative().optional(),
    matchAttempts: contractInteger().nonnegative().optional(),
  })
  .strict();

export type PatchExecutionTelemetry = z.infer<typeof PatchExecutionTelemetrySchema>;

export const ToolExecutionTelemetryDetailSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("command"),
      command: CommandExecutionTelemetrySchema,
    })
    .strict(),
  z
    .object({
      kind: z.literal("filesystem"),
      filesystem: FileSystemExecutionTelemetrySchema,
    })
    .strict(),
  z
    .object({
      kind: z.literal("patch"),
      filesystem: FileSystemExecutionTelemetrySchema,
      patch: PatchExecutionTelemetrySchema,
    })
    .strict(),
]);

export type ToolExecutionTelemetryDetail = z.infer<
  typeof ToolExecutionTelemetryDetailSchema
>;

/**
 * Tool execution results are stored locally following ToolCallResult events; command-only fields may only enter the diagnostic detail,
 * to avoid non-command tools falsifying exitCode facts that do not apply.
 */
export const ToolExecutionTelemetrySchema = z
  .object({
    totalMs: contractInteger().nonnegative().optional(),
    permissionWaitMs: contractInteger().nonnegative().optional(),
    detail: ToolExecutionTelemetryDetailSchema.optional(),
  })
  .strict();

export type ToolExecutionTelemetry = z.infer<typeof ToolExecutionTelemetrySchema>;
