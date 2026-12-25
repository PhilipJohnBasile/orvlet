import { z } from "zod";
import { contractInteger } from "../schema-integer.js";

const text = (max: number) => z.string().max(max);
export const configProvenanceOriginSchema = z
  .object({
    scope: z.enum(["system", "user", "project", "env", "cli", "unknown"]),
    label: text(160),
    path: text(2048).optional(),
  })
  .strict();
export type ConfigProvenanceOrigin = z.infer<typeof configProvenanceOriginSchema>;

export const configProvenanceEntrySchema = z
  .object({
    key: text(1024),
    value: text(512),
    redacted: z.boolean(),
    state: z.enum(["set", "unset", "default", "unknown"]),
    operation: z.enum(["assigned", "merged", "default-fallback", "unknown"]),
    sources: z.array(configProvenanceOriginSchema).max(16),
    resetBy: configProvenanceOriginSchema.optional(),
  })
  .strict();
export type ConfigProvenanceEntry = z.infer<typeof configProvenanceEntrySchema>;

export const configProvenanceReportSchema = z
  .object({
    version: z.literal(1),
    domain: z.literal("cli-runtime-config-startup"),
    entries: z.array(configProvenanceEntrySchema).max(1000),
    diagnostics: z
      .array(
        z
          .object({
            code: text(96),
            path: text(2048).optional(),
            key: text(1024).optional(),
            summary: text(200),
          })
          .strict(),
      )
      .max(100),
    files: z
      .array(
        z
          .object({
            path: text(2048),
            scope: z.enum(["user", "project"]),
            status: z.enum(["loaded", "missing", "skipped", "failed"]),
          })
          .strict(),
      )
      .max(100),
    truncated: z.boolean(),
    totalEntries: contractInteger().nonnegative(),
  })
  .strict();
export type ConfigProvenanceReport = z.infer<typeof configProvenanceReportSchema>;

/** One grammar shared by the command owner and the TUI's busy-command interceptor. */
export function parseConfigProvenanceArgs(args: string): {
  prefix?: string;
  json: boolean;
  error?: string;
} {
  const parts = args.trim().split(/\s+/u).filter(Boolean);
  const json = parts.includes("--json");
  const values = parts.filter((part) => part !== "--json");
  if (
    args.length > 1200 ||
    parts.filter((part) => part === "--json").length > 1 ||
    values.length > 1 ||
    values.some((part) => part.startsWith("-") || part.length > 1024 || /[\p{Cc}]/u.test(part))
  ) {
    return { json, error: "Usage: /debug-config [key-prefix] [--json]" };
  }
  return { json, ...(values[0] ? { prefix: values[0] } : {}) };
}
