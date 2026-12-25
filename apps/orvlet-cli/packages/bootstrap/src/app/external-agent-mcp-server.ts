// The scoped Orvlet MCP server handed to an external ACP agent (specs/external-agents.md, row 3100):
// the agent's own selected tools, called through the same local bridge as every other MCP client.
// Off unless the user selected tools for that agent.
import type { ExternalAgentMcpToolName } from "@orvlet/shared/external-agents";
import { MCP_BRIDGE_FILE_ENV } from "@orvlet/shared/mcp-bridge";
import { resolveMcpBridgeFilePath } from "@orvlet/shared/mcp-bridge-client";
import type { AcpMcpServer } from "@orvlet/adapters/external-agent";

export interface ExternalAgentMcpServerInput {
  title: string;
  tools: readonly ExternalAgentMcpToolName[];
  env: NodeJS.ProcessEnv;
  /** Test seams; the running Orvlet agent process by default. */
  execPath?: string;
  scriptPath?: string;
  isElectron?: boolean;
}

/** The `session/new` server entry, or undefined when the agent's switch is off. */
export function buildExternalAgentMcpServer(
  input: ExternalAgentMcpServerInput,
): AcpMcpServer | undefined {
  if (input.tools.length === 0) return undefined;
  const script = input.scriptPath ?? input.env.ORVLET_MCP_SERVER_SCRIPT ?? process.argv[1];
  if (!script?.trim()) return undefined;
  const bridgeFile = resolveMcpBridgeFilePath(input.env);
  const args = script.endsWith(".ts") ? ["--import", "tsx", script] : [script];
  args.push(
    "mcp",
    "serve",
    "--tools",
    input.tools.join(","),
    "--label",
    input.title,
    "--bridge-file",
    bridgeFile,
  );
  const isElectron = input.isElectron ?? process.versions.electron !== undefined;
  return {
    name: "orvlet",
    command: input.execPath ?? input.env.ORVLET_MCP_SERVER_EXEC ?? process.execPath,
    args,
    env: [
      { name: MCP_BRIDGE_FILE_ENV, value: bridgeFile },
      ...(isElectron ? [{ name: "ELECTRON_RUN_AS_NODE", value: "1" }] : []),
    ],
  };
}

/**
 * The server entry that serves one task's omitted handoff messages from a snapshot file (specs/multi-ai-chat.md, row 3178):
 * the single tool `read_transcript`, no bridge and no other Orvlet tool, so it reaches nothing but that file.
 */
export function buildHandoffTranscriptMcpServer(
  input: { snapshotFile: string; title: string; env: NodeJS.ProcessEnv; execPath?: string; scriptPath?: string; isElectron?: boolean },
): AcpMcpServer | undefined {
  const script = input.scriptPath ?? input.env.ORVLET_MCP_SERVER_SCRIPT ?? process.argv[1];
  if (!script?.trim()) return undefined;
  const args = script.endsWith(".ts") ? ["--import", "tsx", script] : [script];
  args.push("mcp", "serve", "--tools", "read_transcript", "--label", input.title, "--transcript-file", input.snapshotFile);
  const isElectron = input.isElectron ?? process.versions.electron !== undefined;
  return {
    name: "orvlet-task-history",
    command: input.execPath ?? input.env.ORVLET_MCP_SERVER_EXEC ?? process.execPath,
    args,
    env: isElectron ? [{ name: "ELECTRON_RUN_AS_NODE", value: "1" }] : [],
  };
}
