/**
 * Approval of project MCP servers (specs/tool-approvals.md, "Project MCP servers"): the file format
 * shared by the Host (which writes it through the workspace-scoped MCP service), the agent runtime
 * (which starts a project server only in a trusted folder and with a matching approval) and the
 * renderer (which shows the servers that need approval).
 *
 * Pure: no file system or process access. The fingerprint is the SHA-256 of
 * {@link projectMcpLaunchCanonical}; Node callers hash it.
 */
import { z } from "zod";

export const PROJECT_MCP_APPROVALS_VERSION = 1;

/** File name inside `~/.orvlet/cli/` on the machine where the agent runs. */
export const PROJECT_MCP_APPROVALS_FILE_NAME = "project-mcp-approvals.json";
export const PROJECT_MCP_APPROVALS_PATH_SEGMENTS = [".orvlet", "cli", PROJECT_MCP_APPROVALS_FILE_NAME] as const;

const workspaceKeySchema = z.string().trim().min(1).max(4096);
const serverNameSchema = z.string().min(1).max(256);
export const projectMcpFingerprintSchema = z.string().regex(/^[0-9a-f]{64}$/);

const approvalEntrySchema = z.strictObject({
  fingerprint: projectMcpFingerprintSchema,
  approvedAt: z.number().int().nonnegative(),
});
export type ProjectMcpApprovalEntry = z.infer<typeof approvalEntrySchema>;

export const projectMcpApprovalsFileSchema = z.strictObject({
  version: z.literal(PROJECT_MCP_APPROVALS_VERSION),
  workspaces: z.record(
    workspaceKeySchema,
    z.strictObject({ servers: z.record(serverNameSchema, approvalEntrySchema) }),
  ),
});
export type ProjectMcpApprovalsFile = z.infer<typeof projectMcpApprovalsFileSchema>;

export const EMPTY_PROJECT_MCP_APPROVALS_FILE: ProjectMcpApprovalsFile = Object.freeze({
  version: PROJECT_MCP_APPROVALS_VERSION,
  workspaces: Object.freeze({}) as ProjectMcpApprovalsFile["workspaces"],
}) as ProjectMcpApprovalsFile;

export function parseProjectMcpApprovalsText(
  text: string,
): { ok: true; file: ProjectMcpApprovalsFile } | { ok: false; error: string } {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return { ok: false, error: "The project MCP approvals file is not valid JSON." };
  }
  const parsed = projectMcpApprovalsFileSchema.safeParse(json);
  return parsed.success
    ? { ok: true, file: parsed.data }
    : { ok: false, error: "The project MCP approvals file has an unexpected format." };
}

export function serializeProjectMcpApprovalsFile(file: ProjectMcpApprovalsFile): string {
  return `${JSON.stringify(projectMcpApprovalsFileSchema.parse(file), null, 2)}\n`;
}

export function readProjectMcpApproval(
  file: ProjectMcpApprovalsFile | null,
  workspaceKey: string | null,
  serverName: string,
): ProjectMcpApprovalEntry | undefined {
  if (!file || !workspaceKey) return undefined;
  const servers = file.workspaces[workspaceKey]?.servers;
  return servers && Object.hasOwn(servers, serverName) ? servers[serverName] : undefined;
}

export function withProjectMcpApprovals(
  file: ProjectMcpApprovalsFile,
  workspaceKey: string,
  approve: readonly { name: string; fingerprint: string }[],
  revoke: readonly string[],
  now: number,
): ProjectMcpApprovalsFile {
  const servers = { ...file.workspaces[workspaceKey]?.servers };
  for (const name of revoke) delete servers[name];
  for (const server of approve) servers[server.name] = { fingerprint: server.fingerprint, approvedAt: now };
  const workspaces = { ...file.workspaces };
  if (Object.keys(servers).length === 0) delete workspaces[workspaceKey];
  else workspaces[workspaceKey] = { servers };
  return { ...file, workspaces };
}

/** Anything shaped like an MCP server entry of a configuration file or the runtime. */
export interface ProjectMcpServerLike {
  type?: string;
  command?: string;
  args?: readonly string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  http_headers?: Record<string, string>;
  /** stdio working folder (project entries are normalized to an absolute path). */
  cwd?: string;
  /** stdio per-server command sandbox (specs/mcp-sandbox.md). */
  sandbox?: unknown;
}

/** JSON with object keys sorted, so the same sandbox always hashes the same. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value as Record<string, unknown>)
      .sort()
      .filter((key) => (value as Record<string, unknown>)[key] !== undefined)
      .map((key) => `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

/**
 * What an approval covers: the transport, the command and its arguments with the environment (for
 * stdio), or the URL with the headers (for HTTP and SSE). Values are part of the fingerprint only
 * (hashed); the renderer is shown the names of environment variables and headers, never values.
 */
export type ProjectMcpLaunch =
  | {
      transport: "stdio";
      command: string;
      args: string[];
      env: [string, string][];
      /** Since 2026-10: the working folder and the sandbox are covered (specs/project-config-trust.md). */
      cwd: string | null;
      sandbox: string | null;
    }
  | { transport: "http" | "sse"; url: string; headers: [string, string][] };

function sortedEntries(record: Record<string, string> | undefined): [string, string][] {
  return Object.entries(record ?? {})
    .filter(([, value]) => typeof value === "string")
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

export function projectMcpLaunch(server: ProjectMcpServerLike): ProjectMcpLaunch | null {
  const type = server.type ?? (server.command ? "stdio" : server.url ? "http" : undefined);
  if (type === "stdio" && typeof server.command === "string") {
    return {
      transport: "stdio",
      command: server.command,
      args: [...(server.args ?? [])],
      env: sortedEntries(server.env),
      cwd: typeof server.cwd === "string" ? server.cwd : null,
      sandbox: server.sandbox === undefined ? null : canonicalJson(server.sandbox),
    };
  }
  if ((type === "http" || type === "sse") && typeof server.url === "string") {
    return { transport: type, url: server.url, headers: sortedEntries(server.headers ?? server.http_headers) };
  }
  return null;
}

/** The canonical text an approval fingerprint is the SHA-256 of. */
export function projectMcpLaunchCanonical(server: ProjectMcpServerLike): string | null {
  const launch = projectMcpLaunch(server);
  return launch ? JSON.stringify(launch) : null;
}

/** Whether two entries start the same thing (same canonical launch). */
export function sameProjectMcpLaunch(a: ProjectMcpServerLike, b: ProjectMcpServerLike): boolean {
  const left = projectMcpLaunchCanonical(a);
  return left !== null && left === projectMcpLaunchCanonical(b);
}

/** Why a project server was not started. */
export const projectMcpBlockReasonSchema = z.enum(["folder_untrusted", "needs_approval", "changed"]);
export type ProjectMcpBlockReason = z.infer<typeof projectMcpBlockReasonSchema>;

/** What the renderer shows about a project server (`mcp/list` status `projectApproval`). */
export const projectMcpApprovalInfoSchema = z
  .object({
    fingerprint: projectMcpFingerprintSchema,
    approved: z.boolean(),
    reason: projectMcpBlockReasonSchema.optional(),
    transport: z.enum(["stdio", "http", "sse"]),
    command: z.string().max(4096).optional(),
    args: z.array(z.string().max(4096)).max(200).optional(),
    url: z.string().max(4096).optional(),
    envNames: z.array(z.string().max(256)).max(200),
    headerNames: z.array(z.string().max(256)).max(200),
    cwd: z.string().max(4096).optional(),
    /** The server's sandbox as canonical JSON; absent when it has none. */
    sandbox: z.string().max(4096).optional(),
  })
  .strict();
export type ProjectMcpApprovalInfo = z.infer<typeof projectMcpApprovalInfoSchema>;

export function projectMcpApprovalInfo(
  launch: ProjectMcpLaunch,
  fingerprint: string,
  decision: { approved: true } | { approved: false; reason: ProjectMcpBlockReason },
): ProjectMcpApprovalInfo {
  return {
    fingerprint,
    approved: decision.approved,
    ...(decision.approved ? {} : { reason: decision.reason }),
    transport: launch.transport,
    ...(launch.transport === "stdio"
      ? {
          command: launch.command,
          args: launch.args,
          envNames: launch.env.map(([name]) => name),
          headerNames: [],
          ...(launch.cwd ? { cwd: launch.cwd.slice(0, 4096) } : {}),
          ...(launch.sandbox ? { sandbox: launch.sandbox.slice(0, 4096) } : {}),
        }
      : { url: launch.url, envNames: [], headerNames: launch.headers.map(([name]) => name) }),
  };
}

export const PROJECT_MCP_BLOCK_MESSAGES: Record<ProjectMcpBlockReason, string> = {
  folder_untrusted:
    "Not started: this folder is not trusted. Trust it (Settings → Hooks) to allow its MCP servers.",
  needs_approval: "Not started: project MCP servers start only after you approve them in Settings → MCP.",
  changed: "Not started: this server's command or settings changed since you approved it. Approve it again in Settings → MCP.",
};

/** `approveProjectMcpServers` / `revokeProjectMcpServers` of the workspace-scoped MCP service. */
export const projectMcpApprovalUpdateSchema = z.strictObject({
  workspacePath: z.string().trim().min(1).max(4096).optional(),
  workspaceIdentity: z.string().trim().min(1).max(4096).optional(),
  approve: z
    .array(z.strictObject({ name: serverNameSchema, fingerprint: projectMcpFingerprintSchema }))
    .max(100)
    .default([]),
  revoke: z.array(serverNameSchema).max(100).default([]),
});
export type ProjectMcpApprovalUpdate = z.input<typeof projectMcpApprovalUpdateSchema>;
