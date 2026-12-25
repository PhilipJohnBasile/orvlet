// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * MCP bridge contracts for agent live theme restyling (`theme_read` / `theme_set`, specs/themes.md, WS-2E).
 * Pure: Zod schemas only. Separate from CLI `theme.read`/`theme.set` in `mcp-bridge-project.ts`.
 */
import { z } from "zod";
import {
  ORVLET_THEME_RESTYLE_GUIDE,
  isPublishableThemeId,
  publishedThemeFileSchema,
} from "./custom-theme-css.js";

export const MCP_BRIDGE_THEME_METHODS = ["theme.registryRead", "theme.registrySet"] as const;
export type McpBridgeThemeMethod = (typeof MCP_BRIDGE_THEME_METHODS)[number];

export function isMcpBridgeThemeMethod(method: string): method is McpBridgeThemeMethod {
  return (MCP_BRIDGE_THEME_METHODS as readonly string[]).includes(method);
}

export const mcpBridgeThemeAppearanceSchema = z.enum(["system", "light", "dim", "dark"]);
export type McpBridgeThemeAppearance = z.infer<typeof mcpBridgeThemeAppearanceSchema>;

export const publishedThemeSummarySchema = z
  .object({
    id: z.string().min(1).max(64),
    name: z.string().min(1).max(60),
    hasCss: z.boolean(),
    hasBackgroundImage: z.boolean(),
    updatedAt: z.string().max(64).optional(),
    contrastWarningCount: z.number().int().nonnegative(),
  })
  .strict();
export type PublishedThemeSummary = z.infer<typeof publishedThemeSummarySchema>;

export const mcpBridgeThemeRegistryReadParamsSchema = z
  .object({
    themeId: z.string().trim().min(1).max(64).optional(),
  })
  .strict();

export const mcpBridgeThemeRegistrySetParamsSchema = z
  .object({
    themeId: z.string().trim().min(1).max(64).optional(),
    theme: publishedThemeFileSchema.optional(),
    appearance: mcpBridgeThemeAppearanceSchema.optional(),
    callerTaskId: z.string().trim().min(1).max(512).optional(),
    viaAgent: z.boolean().optional(),
    /** Resolved safe local data URI injected by Main after reading a verified background asset. */
    resolvedBackgroundDataUrl: z.string().max(24 * 1024 * 1024).optional(),
  })
  .strict()
  .superRefine((value, context) => {
    if (value.themeId === undefined && value.appearance === undefined) {
      context.addIssue({
        code: "custom",
        message: "Provide themeId, appearance, or both.",
      });
    }
    if (value.viaAgent === true && !value.callerTaskId) {
      context.addIssue({
        code: "custom",
        path: ["callerTaskId"],
        message: "Theme changes from an agent require callerTaskId from a live running turn.",
      });
    }
    if (value.theme !== undefined) {
      if (!value.themeId) {
        context.addIssue({
          code: "custom",
          path: ["themeId"],
          message: "Publishing a theme requires a themeId.",
        });
      } else if (!isPublishableThemeId(value.themeId)) {
        context.addIssue({
          code: "custom",
          path: ["themeId"],
          message: "themeId must be lowercase alphanumeric/hyphen/underscore and cannot overwrite a built-in theme id.",
        });
      }
    }
  });

export const mcpBridgeThemeGuideSchema = z
  .object({
    colorRoles: z.array(z.string()),
    cssSelectors: z.array(z.string()),
    backgroundVariable: z.string(),
    cssMaxBytes: z.number().int().positive(),
    rules: z.array(z.string()),
  })
  .strict();

export const mcpBridgeThemeRegistryReadResultSchema = z
  .object({
    activeThemeId: z.string().min(1).max(64),
    activePublishedThemeId: z.string().min(1).max(64).optional(),
    activeAppearance: mcpBridgeThemeAppearanceSchema,
    builtinThemes: z.array(z.string().min(1).max(64)).max(64),
    publishedThemes: z.array(publishedThemeSummarySchema).max(64),
    requestedTheme: z
      .object({
        id: z.string().min(1).max(64),
        theme: publishedThemeFileSchema,
        contrastWarnings: z.array(z.string()).max(64),
      })
      .strict()
      .nullable()
      .optional(),
    guide: mcpBridgeThemeGuideSchema,
  })
  .strict();

export const mcpBridgeThemeRegistrySetResultSchema = z
  .object({
    applied: z.literal(true),
    activeThemeId: z.string().min(1).max(64),
    activePublishedThemeId: z.string().min(1).max(64).optional(),
    activeAppearance: mcpBridgeThemeAppearanceSchema,
    published: z.boolean(),
    contrastWarnings: z.array(z.string()).max(64),
  })
  .strict();

export const mcpBridgeThemeParamsSchemas = {
  "theme.registryRead": mcpBridgeThemeRegistryReadParamsSchema,
  "theme.registrySet": mcpBridgeThemeRegistrySetParamsSchema,
} as const;

export const mcpBridgeThemeResultSchemas = {
  "theme.registryRead": mcpBridgeThemeRegistryReadResultSchema,
  "theme.registrySet": mcpBridgeThemeRegistrySetResultSchema,
} as const;

export type McpBridgeThemeRegistryReadParams = z.infer<typeof mcpBridgeThemeRegistryReadParamsSchema>;
export type McpBridgeThemeRegistrySetParams = z.infer<typeof mcpBridgeThemeRegistrySetParamsSchema>;
export type McpBridgeThemeRegistryReadResult = z.infer<typeof mcpBridgeThemeRegistryReadResultSchema>;
export type McpBridgeThemeRegistrySetResult = z.infer<typeof mcpBridgeThemeRegistrySetResultSchema>;

export function buildThemeGuidePayload(): z.infer<typeof mcpBridgeThemeGuideSchema> {
  return {
    colorRoles: [...ORVLET_THEME_RESTYLE_GUIDE.colorRoles],
    cssSelectors: [...ORVLET_THEME_RESTYLE_GUIDE.cssSelectors],
    backgroundVariable: ORVLET_THEME_RESTYLE_GUIDE.backgroundVariable,
    cssMaxBytes: ORVLET_THEME_RESTYLE_GUIDE.cssMaxBytes,
    rules: [...ORVLET_THEME_RESTYLE_GUIDE.rules],
  };
}
