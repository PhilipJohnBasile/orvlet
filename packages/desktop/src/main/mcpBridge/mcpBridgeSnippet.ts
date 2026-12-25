// The configuration snippet Settings shows (specs/mcp-server-mode.md, "The switch"): the command
// the app itself uses to run its agent, with `mcp serve` in place of the protocol arguments, and
// the bridge file. Never the token. Electron-free and pure.
import { MCP_BRIDGE_FILE_ENV, formatMcpBridgeSnippet } from "@orvlet/shared/mcp-bridge";

export interface ResolvedAgentCommand {
  command: string;
  args?: string[];
  env?: Record<string, string>;
  storagePreparationEntry?: string;
}

const PROTOCOL_ARGS = new Set(["app-server", "agent-server", "--stdio"]);

export function buildMcpServeCommand(resolved: ResolvedAgentCommand): {
  command: string;
  args: string[];
  env: Record<string, string>;
} {
  const runAsNode = resolved.env?.ELECTRON_RUN_AS_NODE === "1";
  const env: Record<string, string> = runAsNode ? { ELECTRON_RUN_AS_NODE: "1" } : {};
  const args: string[] = [];
  const source = resolved.args ?? [];
  for (let index = 0; index < source.length; index += 1) {
    const arg = source[index]!;
    if (PROTOCOL_ARGS.has(arg)) continue;
    if (arg === "--surface") {
      index += 1;
      continue;
    }
    if (arg.startsWith("--surface=")) continue;
    args.push(arg);
  }
  return { command: resolved.command, args: [...args, "mcp", "serve"], env };
}

export function buildMcpBridgeSnippet(resolved: ResolvedAgentCommand, bridgeFilePath: string): string {
  const command = buildMcpServeCommand(resolved);
  return formatMcpBridgeSnippet({
    command: command.command,
    args: command.args,
    env: { ...command.env, [MCP_BRIDGE_FILE_ENV]: bridgeFilePath },
  });
}
