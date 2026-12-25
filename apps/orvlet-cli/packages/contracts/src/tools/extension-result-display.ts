import { z } from "zod";

/** Limits of an extension tool's rendered result (specs/extensions.md, "Result display"). */
export const EXTENSION_RESULT_DISPLAY_LIMITS = {
  markdownChars: 50_000,
  columns: 20,
  rows: 200,
  cellChars: 1_000,
} as const;

/**
 * A declarative rendering an extension tool returns beside its model text: Markdown (rendered
 * without raw HTML) or a table of plain-text cells. Keep in sync with
 * packages/shared/src/orvlet-protocol-v4/toolDisplay.ts.
 */
export const extensionResultDisplayPayloadSchema = z
  .object({
    kind: z.literal("extension_result"),
    extensionId: z.string().min(1).max(256),
    format: z.enum(["markdown", "table"]),
    markdown: z.string().max(EXTENSION_RESULT_DISPLAY_LIMITS.markdownChars).optional(),
    columns: z.array(z.string().max(200)).min(1).max(EXTENSION_RESULT_DISPLAY_LIMITS.columns).optional(),
    rows: z
      .array(z.array(z.string().max(EXTENSION_RESULT_DISPLAY_LIMITS.cellChars)).max(EXTENSION_RESULT_DISPLAY_LIMITS.columns))
      .max(EXTENSION_RESULT_DISPLAY_LIMITS.rows)
      .optional(),
  })
  .strict();
export type ExtensionResultDisplayPayload = z.infer<typeof extensionResultDisplayPayloadSchema>;

/** A Markdown display carries only `markdown`; a table display carries `columns` and `rows`. */
export function isWellFormedExtensionResultDisplay(value: ExtensionResultDisplayPayload): boolean {
  return value.format === "markdown"
    ? value.markdown !== undefined && !value.columns && !value.rows
    : value.columns !== undefined && value.rows !== undefined && value.markdown === undefined
      && value.rows.every((row) => row.length === value.columns!.length);
}
