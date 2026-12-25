// Host side of project MCP server approvals (specs/tool-approvals.md, "Project MCP servers"):
// writes the user-level file that the agent runtime on this machine reads before it starts a
// project server. Asynchronous I/O only; written atomically, under a file lock, with mode 0600.
// The fingerprints come from the agent's `mcp/list` status (`projectApproval`), which is the
// launch the user was shown, so an approval covers exactly that launch.
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { atomicWritePrivateTextFile, withFileLock } from "@orvlet/shared/node";
import { folderTrustKey } from "@orvlet/shared/folder-trust";
import {
  EMPTY_PROJECT_MCP_APPROVALS_FILE,
  PROJECT_MCP_APPROVALS_PATH_SEGMENTS,
  parseProjectMcpApprovalsText,
  projectMcpApprovalUpdateSchema,
  serializeProjectMcpApprovalsFile,
  withProjectMcpApprovals,
  type ProjectMcpApprovalsFile,
} from "@orvlet/shared/project-mcp-approval";

export interface ProjectMcpApprovalsOptions {
  env?: NodeJS.ProcessEnv;
  /** Test seam: absolute file path. */
  settingsPath?: string;
  now?: () => number;
}

export function resolveProjectMcpApprovalsPath(options: ProjectMcpApprovalsOptions = {}): string {
  if (options.settingsPath) return options.settingsPath;
  const env = options.env ?? process.env;
  return join(env.HOME?.trim() || homedir(), ...PROJECT_MCP_APPROVALS_PATH_SEGMENTS);
}

async function readApprovals(filePath: string): Promise<{ file: ProjectMcpApprovalsFile | null; error?: string }> {
  let text: string;
  try {
    text = await readFile(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { file: null };
    return { file: null, error: `The project MCP approvals file could not be read: ${(error as Error).message}` };
  }
  const parsed = parseProjectMcpApprovalsText(text);
  return parsed.ok ? { file: parsed.file } : { file: null, error: parsed.error };
}

export function createProjectMcpApprovalsAccess(options: ProjectMcpApprovalsOptions = {}) {
  const filePath = resolveProjectMcpApprovalsPath(options);
  const now = options.now ?? Date.now;
  return {
    filePath,
    /** Approves (once) and revokes project servers of one workspace. */
    async update(update: unknown): Promise<{ approved: string[]; revoked: string[] }> {
      const parsed = projectMcpApprovalUpdateSchema.parse(update);
      const key = folderTrustKey({
        ...(parsed.workspacePath ? { workspacePath: parsed.workspacePath } : {}),
        ...(parsed.workspaceIdentity ? { workspaceIdentity: parsed.workspaceIdentity } : {}),
      });
      if (!key) throw new Error("A project path or identity is required.");
      return withFileLock(filePath, async () => {
        const loaded = await readApprovals(filePath);
        if (loaded.error) {
          // Never replace a file that cannot be read back; the user fixes or removes it first.
          throw new Error(`${loaded.error} Fix or remove ${filePath}, then try again.`);
        }
        const next = withProjectMcpApprovals(
          loaded.file ?? EMPTY_PROJECT_MCP_APPROVALS_FILE,
          key,
          parsed.approve,
          parsed.revoke,
          now(),
        );
        await atomicWritePrivateTextFile(filePath, serializeProjectMcpApprovalsFile(next));
        return { approved: parsed.approve.map((server) => server.name), revoked: [...parsed.revoke] };
      });
    },
  };
}
