// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * `theme_read` and `theme_set` MCP tools for `orvlet mcp serve` (specs/themes.md, WS-2E).
 * Keeps shared `server.ts` edits minimal while exposing Orvlet's local-only live theme registry.
 */
import type { Tool } from "@modelcontextprotocol/server";
import { publishedThemeFileSchema } from "@orvlet/shared/custom-theme-css";
import {
  mcpBridgeThemeAppearanceSchema,
  mcpBridgeThemeRegistrySetParamsSchema,
  type McpBridgeClientInfo,
  type McpBridgeMethod,
  type McpBridgeParams,
  type McpBridgeResult,
} from "@orvlet/shared/mcp-bridge";
import { z } from "zod";
import type { ProjectToolResult } from "./project-tools.js";

type ThemeBridgeCaller = <M extends McpBridgeMethod>(
  method: M,
  params: McpBridgeParams<M>,
  client: McpBridgeClientInfo,
) => Promise<McpBridgeResult<M>>;

export const TOOL_THEME_READ: Tool = {
  name: "theme_read",
  title: "Read Orvlet themes and restyle guide",
  description:
    "Reads Orvlet's active theme, appearance mode, built-in and published local themes, DESIGN.md color roles, and sandboxed CSS selector guide. Call before theme_set.",
  inputSchema: {
    type: "object",
    properties: {
      theme_id: {
        type: "string",
        description: "Optional published theme id to read in full.",
      },
    },
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true, openWorldHint: false },
};

export const TOOL_THEME_SET: Tool = {
  name: "theme_set",
  title: "Restyle Orvlet live theme",
  description:
    "Publishes or updates a local theme (with DESIGN.md color tokens, sandboxed local CSS <= 100 KB, or local raster background image) and/or switches Orvlet's active theme and appearance mode. Requires user confirmation in Orvlet and rejects remote CSS URLs or @import.",
  inputSchema: {
    type: "object",
    properties: {
      theme_id: {
        type: "string",
        description: "Built-in theme id or lowercase published theme id.",
      },
      appearance: {
        type: "string",
        enum: ["system", "light", "dim", "dark"],
        description: "Optional appearance mode override.",
      },
      theme: {
        type: "object",
        description: "Published theme payload (name, optional light/dim/dark tokens, optional local-only css, optional local backgroundImagePath).",
        properties: {
          name: { type: "string" },
          light: { type: "object", additionalProperties: { type: "string" } },
          dim: { type: "object", additionalProperties: { type: "string" } },
          dark: { type: "object", additionalProperties: { type: "string" } },
          css: { type: "string" },
          backgroundImagePath: { type: "string" },
          backgroundOpacity: { type: "number" },
        },
        required: ["name"],
        additionalProperties: false,
      },
      caller_task_id: {
        type: "string",
        description:
          "Live running Orvlet task id from the active agent turn (required unless the MCP server was started with --task-id).",
      },
    },
    additionalProperties: false,
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
};

export const THEME_TOOLS: readonly Tool[] = [TOOL_THEME_READ, TOOL_THEME_SET];

export const themeInputSchemas = {
  theme_read: z
    .object({
      theme_id: z.string().trim().min(1).max(64).optional(),
    })
    .strict(),
  theme_set: z
    .object({
      theme_id: z.string().trim().min(1).max(64).optional(),
      appearance: mcpBridgeThemeAppearanceSchema.optional(),
      theme: publishedThemeFileSchema.optional(),
      caller_task_id: z.string().trim().min(1).max(512).optional(),
    })
    .strict()
    .refine((value) => value.theme_id !== undefined || value.appearance !== undefined, {
      message: "Provide theme_id, appearance, or both.",
    }),
} as const;

export type ThemeToolName = keyof typeof themeInputSchemas;

export function isThemeToolName(name: string): name is ThemeToolName {
  return name === "theme_read" || name === "theme_set";
}

export async function runThemeTool(
  name: ThemeToolName,
  input: unknown,
  client: McpBridgeClientInfo,
  bridge: ThemeBridgeCaller,
  options?: { defaultTaskId?: string },
): Promise<ProjectToolResult> {
  if (name === "theme_read") {
    const args = input as z.infer<(typeof themeInputSchemas)["theme_read"]>;
    const result = await bridge(
      "theme.registryRead",
      args.theme_id ? { themeId: args.theme_id } : {},
      client,
    );
    return { value: result };
  }

  const args = input as z.infer<(typeof themeInputSchemas)["theme_set"]>;
  const callerTaskId = (args.caller_task_id ?? options?.defaultTaskId)?.trim();
  if (!callerTaskId) {
    return {
      error:
        "theme_set requires a live running turn: pass caller_task_id (or start orvlet mcp serve with --task-id).",
    };
  }
  const parsed = mcpBridgeThemeRegistrySetParamsSchema.safeParse({
    ...(args.theme_id ? { themeId: args.theme_id } : {}),
    ...(args.theme ? { theme: args.theme } : {}),
    ...(args.appearance ? { appearance: args.appearance } : {}),
    callerTaskId,
    viaAgent: true,
  });
  if (!parsed.success) {
    return { error: parsed.error.issues[0]?.message ?? "Invalid theme_set arguments." };
  }
  const result = await bridge("theme.registrySet", parsed.data, client);
  return { value: result };
}
