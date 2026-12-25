import { z } from "zod";

/**
 * Per-tab `prefers-color-scheme` emulation for the embedded browser
 * (specs/project-environments.md, "Color scheme"). `null` restores the system scheme.
 */
export const browserColorSchemeSchema = z.enum(["light", "dark"]);
export type BrowserColorScheme = z.infer<typeof browserColorSchemeSchema>;

export const browserViewSetColorSchemeRequestSchema = z
  .object({
    tabId: z.string().trim().min(1),
    scheme: browserColorSchemeSchema.nullable(),
  })
  .strict();
export type BrowserViewSetColorSchemeRequest = z.infer<
  typeof browserViewSetColorSchemeRequestSchema
>;
