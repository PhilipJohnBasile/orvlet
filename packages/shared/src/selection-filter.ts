import { z } from "zod";

export const SELECTION_FILTER_MAX_BYTES = 2 * 1024 * 1024;
export const SELECTION_FILTER_STDERR_MAX_BYTES = 64 * 1024;
export const SELECTION_FILTER_TIMEOUT_MS = 30_000;
const utf8Length = (text: string) => new TextEncoder().encode(text).byteLength;
const boundedText = (bytes: number) =>
  z
    .string()
    .max(bytes)
    .refine((text) => utf8Length(text) <= bytes && !text.includes("\0"));
const path = z
  .string()
  .min(1)
  .max(4096)
  .refine((text) => !text.includes("\0"));
const identity = z
  .string()
  .max(4096)
  .refine((text) => !text.includes("\0"))
  .transform((text) => text.trim());
const token = z.string().uuid();

export const selectionFilterOwnerSchema = z
  .object({
    runId: token,
    cancellationKey: token,
    workspaceRoot: path,
    workspaceIdentity: identity.optional(),
  })
  .strict();

export const selectionFilterRequestSchema = selectionFilterOwnerSchema
  .extend({
    path,
    command: boundedText(16 * 1024).refine((text) => Boolean(text.trim()) && !text.includes("\0")),
    input: boundedText(SELECTION_FILTER_MAX_BYTES).refine((text) => !text.includes("\0")),
  })
  .strict();

export const selectionFilterResultSchema = z.discriminatedUnion("status", [
  z
    .object({
      status: z.literal("succeeded"),
      stdout: boundedText(SELECTION_FILTER_MAX_BYTES),
      stderr: boundedText(SELECTION_FILTER_STDERR_MAX_BYTES),
      exitCode: z.literal(0),
    })
    .strict(),
  z
    .object({
      status: z.enum(["failed", "refused", "cancelled", "timed-out"]),
      message: z.string().max(1000),
      stderr: boundedText(SELECTION_FILTER_STDERR_MAX_BYTES).default(""),
      exitCode: z.number().int().nullable().optional(),
    })
    .strict(),
]);

export type SelectionFilterOwner = z.infer<typeof selectionFilterOwnerSchema>;
export type SelectionFilterRequest = z.infer<typeof selectionFilterRequestSchema>;
export type SelectionFilterResult = z.infer<typeof selectionFilterResultSchema>;
