// Project MCP servers (specs/tool-approvals.md, "Project MCP servers"). A server declared by the
// project's own files (`orvlet.json` / `.orvlet/config.json` from the repository root down, or the
// workspace's `.agents/mcp.json`) runs code as soon as it starts, so it starts only when the folder
// is trusted AND the user approved exactly that launch (transport, command, arguments and
// environment, or URL and headers). This mirrors the hook model: folder trust first, then a
// per-declaration approval. User-scope, plugin, built-in and inherited servers are not affected.
//
// The gate is evaluated by the agent, which starts the servers, from the files it reads itself; the
// list the desktop hands over is checked against them by name, so a stale or forged list cannot
// start an unapproved project server.
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { McpServerConfig } from "@orvlet/contracts";
import {
  FOLDER_TRUST_PATH_SEGMENTS,
  folderTrustKey,
  isFolderTrustedForAutomation,
  parseFolderTrustText,
  type FolderTrustFile,
} from "@orvlet/shared/folder-trust";
import {
  PROJECT_MCP_APPROVALS_PATH_SEGMENTS,
  PROJECT_MCP_BLOCK_MESSAGES,
  parseProjectMcpApprovalsText,
  projectMcpApprovalInfo,
  projectMcpLaunch,
  readProjectMcpApproval,
  sameProjectMcpLaunch,
  type ProjectMcpApprovalInfo,
  type ProjectMcpApprovalsFile,
} from "@orvlet/shared/project-mcp-approval";

export interface ProjectMcpGate {
  /** Project servers that must not start, with the reason shown to the user. */
  blocked: Map<string, { message: string; approval?: ProjectMcpApprovalInfo }>;
  /** Every project server in the list (blocked or approved), for Settings → MCP. */
  projectServers: Map<string, ProjectMcpApprovalInfo>;
}

export const EMPTY_PROJECT_MCP_GATE: ProjectMcpGate = Object.freeze({
  blocked: new Map(),
  projectServers: new Map(),
}) as ProjectMcpGate;

export interface ProjectMcpGateInput {
  /** The servers that would be connected (after every merge). */
  servers: Record<string, McpServerConfig>;
  /** The project scope's declarations, as the agent read them (ConfigResult.sources.project.mcpServers). */
  projectDeclarations: Record<string, McpServerConfig>;
  /** The user scope's declarations: an entry that launches exactly the user's server is the user's. */
  userDeclarations?: Record<string, McpServerConfig>;
  /** Plugin servers: an entry that launches exactly a plugin's server is the plugin's. */
  pluginServers?: Record<string, McpServerConfig>;
  /** Built-in and inherited (already approved by the Host) servers. */
  exemptNames?: Iterable<string>;
  workspacePath: string;
  workspaceIdentity?: string;
  env?: NodeJS.ProcessEnv;
  /** Test seam. */
  read?: (path: string) => Promise<string>;
}

function homeOf(env: NodeJS.ProcessEnv | undefined): string {
  return env?.HOME?.trim() || homedir();
}

async function readOptional(
  path: string,
  read: (path: string) => Promise<string>,
): Promise<{ text: string | null; error: boolean }> {
  try {
    return { text: await read(path), error: false };
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT"
      ? { text: null, error: false }
      : { text: null, error: true };
  }
}

export function projectMcpFingerprint(server: McpServerConfig): string | null {
  const launch = projectMcpLaunch(server);
  return launch ? createHash("sha256").update(JSON.stringify(launch)).digest("hex") : null;
}

/** Decides which project servers may start (specs/tool-approvals.md, "Project MCP servers"). */
export async function evaluateProjectMcpGate(input: ProjectMcpGateInput): Promise<ProjectMcpGate> {
  const exempt = new Set(input.exemptNames ?? []);
  const candidates = Object.entries(input.servers).filter(([name, server]) => {
    if (exempt.has(name) || !Object.hasOwn(input.projectDeclarations, name)) return false;
    const user = input.userDeclarations?.[name];
    if (user && sameProjectMcpLaunch(server, user)) return false;
    const plugin = input.pluginServers?.[name];
    if (plugin && sameProjectMcpLaunch(server, plugin)) return false;
    return true;
  });
  if (candidates.length === 0) return { blocked: new Map(), projectServers: new Map() };

  const read = input.read ?? ((path: string) => readFile(path, "utf8"));
  const home = homeOf(input.env);
  const [trustRead, approvalsRead] = await Promise.all([
    readOptional(join(home, ...FOLDER_TRUST_PATH_SEGMENTS), read),
    readOptional(join(home, ...PROJECT_MCP_APPROVALS_PATH_SEGMENTS), read),
  ]);
  let trustFile: FolderTrustFile | null = null;
  let trustError = trustRead.error;
  if (trustRead.text !== null) {
    const parsed = parseFolderTrustText(trustRead.text);
    if (parsed.ok) trustFile = parsed.file;
    else trustError = true;
  }
  const key = folderTrustKey({ workspacePath: input.workspacePath, workspaceIdentity: input.workspaceIdentity });
  // Fails closed (specs/project-config-trust.md): a missing, unmigrated (CLI-only) or unreadable
  // trust file trusts nothing, so every project server needs folder trust and its approval.
  const folderTrusted = isFolderTrustedForAutomation({ file: trustFile, readError: trustError, key });
  let approvals: ProjectMcpApprovalsFile | null = null;
  if (approvalsRead.text !== null) {
    const parsed = parseProjectMcpApprovalsText(approvalsRead.text);
    // An unreadable approvals file approves nothing (and is never overwritten silently).
    if (parsed.ok) approvals = parsed.file;
  }

  const blocked = new Map<string, { message: string; approval?: ProjectMcpApprovalInfo }>();
  const projectServers = new Map<string, ProjectMcpApprovalInfo>();
  for (const [name, server] of candidates) {
    const launch = projectMcpLaunch(server);
    const fingerprint = projectMcpFingerprint(server);
    if (!launch || !fingerprint) {
      // Not a launch that can be approved: it never starts.
      blocked.set(name, { message: PROJECT_MCP_BLOCK_MESSAGES.needs_approval });
      continue;
    }
    const approval = readProjectMcpApproval(approvals, key, name);
    const approved = folderTrusted && approval?.fingerprint === fingerprint;
    if (approved) {
      projectServers.set(name, projectMcpApprovalInfo(launch, fingerprint, { approved: true }));
      continue;
    }
    const reason = !folderTrusted ? "folder_untrusted" : approval ? "changed" : "needs_approval";
    const info = projectMcpApprovalInfo(launch, fingerprint, { approved: false, reason });
    projectServers.set(name, info);
    blocked.set(name, { message: PROJECT_MCP_BLOCK_MESSAGES[reason], approval: info });
  }
  return { blocked, projectServers };
}
