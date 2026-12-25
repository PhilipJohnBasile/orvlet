/**
 * Per-server command sandbox of a stdio MCP server (specs/mcp-sandbox.md). Pure: safe in every
 * environment. The same Seatbelt/bubblewrap profile as sandboxed Bash commands
 * (specs/command-sandbox.md) confines the server process and everything it starts.
 */
import { z } from "zod";

export const MCP_SERVER_SANDBOX_MAX_FOLDERS = 16;

export const mcpServerSandboxSchema = z
  .object({
    /** Read only: writes only to temporary folders. Workspace write: also the project folder. */
    mode: z.enum(["read-only", "workspace-write"]),
    /** Network for the server process: off (default) or on. */
    network: z.enum(["off", "on"]).optional(),
    /** Extra absolute folders the server may write (the per-server folder grants). */
    writableFolders: z
      .array(z.string().trim().min(1).max(4096).refine((value) => value.startsWith("/"), "must be an absolute path"))
      .max(MCP_SERVER_SANDBOX_MAX_FOLDERS)
      .optional(),
  })
  .strict();

export type McpServerSandbox = z.infer<typeof mcpServerSandboxSchema>;

export function parseMcpServerSandbox(value: unknown): McpServerSandbox | undefined {
  const parsed = mcpServerSandboxSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}
