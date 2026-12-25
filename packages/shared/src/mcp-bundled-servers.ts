// MCP servers that ship inside the app (specs/media-edit-mcp.md, "Built-in entry"): the
// runtime-validated list Main returns to Settings → MCP and the new-server draft a pick opens.
// Listing a server never starts, enables or saves it; the user reviews the prefilled form and saves.
import { z } from "zod";
import type { McpPresetServerDraft } from "./mcp-presets.js";

export const bundledMcpServerSchema = z
  .object({
    id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/u),
    title: z.string().min(1).max(120),
    description: z.string().min(1).max(500),
    /** The executable that runs the bundled script (the app itself in Node mode). */
    command: z.string().min(1).max(1_000),
    args: z.array(z.string().max(2_000)).max(16),
    env: z.record(z.string().max(200), z.string().max(2_000)),
    /** Programs the server needs on the user's Mac and does not ship, shown as a note. */
    requires: z.array(z.string().max(120)).max(8),
  })
  .strict();
export type BundledMcpServer = z.infer<typeof bundledMcpServerSchema>;

export const bundledMcpServerListSchema = z.array(bundledMcpServerSchema).max(16);

export function bundledMcpServerDraft(server: BundledMcpServer): McpPresetServerDraft {
  return {
    key: `bundled:${server.id}`,
    label: server.title,
    name: server.id,
    type: "stdio",
    command: server.command,
    args: server.args,
    env: server.env,
    requiredInputs: [],
    secretInputs: [],
  };
}
