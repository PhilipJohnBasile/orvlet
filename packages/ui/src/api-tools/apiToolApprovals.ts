// MCP tools through the Engine API (specs/engine-api-mcp-tools.md): the approvals this window shows,
// shared by the host that asks and the sidebar entry that reopens them, and the pure helpers.
import {
  API_TOOL_ARGUMENTS_PREVIEW_CHARS,
  API_TOOL_MAX_ARTIFACTS,
  API_TOOL_MAX_SOURCES,
  type ApiToolArtifact,
  type ApiToolSource,
  type ApiToolWindowRequest,
} from "@orvlet/shared";

export interface ApiToolApproval {
  request: ApiToolWindowRequest;
  /** The plain-English question the rules answered with ("Use “tool” from server?"). */
  title: string;
  /** What the server offers now; kept with an "Allow for this key" rule. */
  fingerprint?: string;
  /** The key's rule was made for something the server no longer offers: Main drops it. */
  dropRule?: boolean;
}

/** The dialog ignores clicks this long after it shows a new request. */
export const API_TOOL_DIALOG_SETTLE_MS = 600;

/**
 * What a server offers for one tool: SHA-256 (hex) of its sorted tool names and that tool's input
 * schema. A per-key rule made for another fingerprint no longer counts.
 */
export async function apiToolFingerprint(tools: ReadonlyArray<{ name: string; inputSchema: unknown }>, toolName: string): Promise<string> {
  const names = tools.map((tool) => tool.name).sort();
  const schema = tools.find((tool) => tool.name === toolName)?.inputSchema ?? null;
  const bytes = new TextEncoder().encode(JSON.stringify({ names, tool: toolName, schema }));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

type Listener = () => void;
let approvals: ApiToolApproval[] = [];
const listeners = new Set<Listener>();

export const apiToolApprovals = {
  all: (): readonly ApiToolApproval[] => approvals,
  add(approval: ApiToolApproval) {
    approvals = [...approvals.filter((item) => item.request.requestId !== approval.request.requestId), approval];
    for (const listener of listeners) listener();
  },
  remove(requestId: string) {
    if (!approvals.some((item) => item.request.requestId === requestId)) return;
    approvals = approvals.filter((item) => item.request.requestId !== requestId);
    for (const listener of listeners) listener();
  },
  subscribe(listener: Listener): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
};

/** A local project of this window with the key's project identity; a remote project never matches. */
export function findApiToolProject<T extends { workspacePath: string; workspaceIdentity?: string; endpointKey?: string }>(
  projects: readonly T[],
  workspace: { workspacePath: string; workspaceIdentity?: string },
): T | undefined {
  const key = workspace.workspaceIdentity?.trim() || workspace.workspacePath;
  return projects.find((project) => !project.endpointKey && (project.workspaceIdentity?.trim() || project.workspacePath) === key);
}

/** An MCP result as the text the model gets: its text parts, else the structured content as JSON. */
export function apiToolResultText(result: Record<string, unknown>): string {
  const content = Array.isArray(result.content) ? (result.content as Array<Record<string, unknown>>) : [];
  const texts = content.filter((part) => typeof part === "object" && part !== null && part.type === "text" && typeof part.text === "string").map((part) => part.text as string);
  const body = texts.length > 0 ? texts.join("\n") : JSON.stringify(result.structuredContent ?? result.content ?? {});
  return result.isError === true ? `Error: ${body}` : body;
}

const hex = (bytes: ArrayBuffer): string => [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
const text = (value: unknown, max: number): string | undefined => (typeof value === "string" && value.length > 0 ? value.slice(0, max) : undefined);

/** Decodes base64 (strict alphabet); null when malformed. */
function decodeBase64(data: string): Uint8Array | null {
  if (!/^[A-Za-z0-9+/]*={0,2}$/u.test(data) || data.length % 4 === 1) return null;
  try {
    const binary = atob(data);
    return Uint8Array.from(binary, (char) => char.charCodeAt(0));
  } catch {
    return null;
  }
}

async function artifactOf(
  type: ApiToolArtifact["type"],
  mimeType: unknown,
  data: unknown,
  extra: { uri?: string; name?: string } = {},
): Promise<ApiToolArtifact | null> {
  const mime = text(mimeType, 128);
  if (!mime || typeof data !== "string") return null;
  const bytes = decodeBase64(data);
  if (!bytes) return null;
  const digest = await crypto.subtle.digest("SHA-256", bytes as BufferSource);
  return { type, mimeType: mime, data, sha256: hex(digest), bytes: bytes.length, ...(extra.uri ? { uri: extra.uri } : {}), ...(extra.name ? { name: extra.name } : {}) };
}

/**
 * An MCP result as what the Engine API gets: the model's text, the sources it cites (resource links
 * and embedded text resources) and the artifacts it produced (images, audio, embedded blobs).
 * Malformed parts are ignored. Nothing is fetched or written.
 */
export async function apiToolResultParts(
  result: Record<string, unknown>,
): Promise<{ output: string; sources: ApiToolSource[]; artifacts: ApiToolArtifact[] }> {
  const output = apiToolResultText(result);
  const sources: ApiToolSource[] = [];
  const artifacts: ApiToolArtifact[] = [];
  const content = Array.isArray(result.content) ? (result.content as unknown[]) : [];
  for (const raw of content) {
    if (typeof raw !== "object" || raw === null) continue;
    const part = raw as Record<string, unknown>;
    if (part.type === "resource_link") {
      const uri = text(part.uri, 4096);
      if (!uri || sources.length >= API_TOOL_MAX_SOURCES) continue;
      const title = text(part.title, 512) ?? text(part.name, 512);
      const mimeType = text(part.mimeType, 128);
      sources.push({ type: "resource_link", uri, ...(title ? { title } : {}), ...(mimeType ? { mimeType } : {}) });
    } else if (part.type === "image" || part.type === "audio") {
      if (artifacts.length >= API_TOOL_MAX_ARTIFACTS) continue;
      const artifact = await artifactOf(part.type, part.mimeType, part.data);
      if (artifact) artifacts.push(artifact);
    } else if (part.type === "resource" && typeof part.resource === "object" && part.resource !== null) {
      const resource = part.resource as Record<string, unknown>;
      const uri = text(resource.uri, 4096);
      if (!uri) continue;
      if (typeof resource.text === "string") {
        if (sources.length >= API_TOOL_MAX_SOURCES) continue;
        const title = text(resource.title, 512) ?? text(part.title, 512) ?? text(part.name, 512);
        const mimeType = text(resource.mimeType, 128);
        sources.push({ type: "resource", uri, ...(title ? { title } : {}), ...(mimeType ? { mimeType } : {}) });
      } else if (typeof resource.blob === "string") {
        if (artifacts.length >= API_TOOL_MAX_ARTIFACTS) continue;
        const name = text(resource.name, 512) ?? text(part.name, 512);
        const artifact = await artifactOf("file", resource.mimeType, resource.blob, { uri, ...(name ? { name } : {}) });
        if (artifact) artifacts.push(artifact);
      }
    }
  }
  return { output, sources, artifacts };
}

/** The arguments as shown in the approval: pretty JSON, cut and marked when long. */
export function apiToolArgumentsPreview(argumentsValue: Record<string, unknown> | undefined): string {
  const text = JSON.stringify(argumentsValue ?? {}, null, 2);
  return text.length > API_TOOL_ARGUMENTS_PREVIEW_CHARS ? `${text.slice(0, API_TOOL_ARGUMENTS_PREVIEW_CHARS)}\n… (cut)` : text;
}
