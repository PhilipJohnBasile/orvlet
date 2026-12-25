import { SkillsClient, SkillVerificationError, type Skill } from "@modelcontextprotocol/client/ext/skills";
import type {
  McpCallToolOptions,
  McpGetSkillRequest,
  McpGetSkillResult,
  McpListSkillsRequest,
  McpReadSkillDirectoryRequest,
  McpReadSkillFileRequest,
  McpSkillDescriptor,
  McpSkillDirectoryListing,
  McpSkillFile,
  McpSkillListing,
} from "@orvlet/contracts";
import { DEFAULT_MCP_TIMEOUT_MS } from "./adapter-policy.js";
import type { McpServerRecord } from "./adapter-types.js";
import { withTimeout } from "./timeout.js";

function toDescriptor(serverName: string, skill: Skill): McpSkillDescriptor {
  return {
    serverName,
    uri: skill.uri,
    name: skill.frontmatter.name,
    description: skill.frontmatter.description,
    frontmatter: skill.frontmatter as Record<string, unknown>,
    resources:
      skill.resources === "dynamic"
        ? "dynamic"
        : skill.resources.map((entry) => ({
            uri: entry.uri,
            ...(typeof entry.mimeType === "string" ? { mimeType: entry.mimeType } : {}),
            size: entry.size,
            digest: entry.digest,
          })),
  };
}

function describeRequestedSkillUri(skillUri: string, ref?: string): string {
  if (!ref) return skillUri;
  try {
    const root = skillUri.endsWith("/SKILL.md")
      ? `${skillUri.slice(0, -"/SKILL.md".length)}/`
      : skillUri;
    const resolved = new URL(ref, root);
    resolved.hash = "";
    return resolved.href;
  } catch {
    return ref;
  }
}

function toSdkSkill(skill: McpSkillDescriptor): Skill {
  return {
    uri: skill.uri,
    frontmatter: skill.frontmatter as Skill["frontmatter"],
    resources: skill.resources as Skill["resources"],
  };
}

function requireConnectedSkillRecord(
  records: ReadonlyMap<string, McpServerRecord>,
  serverName: string,
): { record: McpServerRecord; skills: SkillsClient } {
  const record = records.get(serverName);
  if (!record?.client || record.status.status !== "connected") {
    throw new Error(`MCP server is not connected: ${serverName}`);
  }
  return { record, skills: new SkillsClient(record.client) };
}

export function listConnectedSkillServers(records: ReadonlyMap<string, McpServerRecord>): string[] {
  const names: string[] = [];
  for (const [serverName, record] of records) {
    if (record.status.status !== "connected" || !record.client) continue;
    if (new SkillsClient(record.client).supported) names.push(serverName);
  }
  return names;
}

export async function listMcpSkills(
  records: ReadonlyMap<string, McpServerRecord>,
  request: McpListSkillsRequest = {},
  options: McpCallToolOptions = {},
): Promise<McpSkillListing> {
  const listing: McpSkillListing = { skills: [], errors: [] };
  const names = request.serverName ? [request.serverName] : listConnectedSkillServers(records);
  for (const serverName of names) {
    const record = records.get(serverName);
    if (!record?.client || record.status.status !== "connected") {
      listing.errors.push({ serverName, error: "The server is not connected" });
      continue;
    }
    const skillsClient = new SkillsClient(record.client);
    if (!skillsClient.supported) {
      listing.errors.push({ serverName, error: "The server does not offer skills" });
      continue;
    }
    const timeoutMs = options.timeoutMs ?? record.config.timeoutMs ?? DEFAULT_MCP_TIMEOUT_MS;
    try {
      const page = await withTimeout(
        skillsClient.list(request.cursor ? { cursor: request.cursor } : undefined),
        timeoutMs,
        `MCP skill listing of ${serverName} timed out after ${timeoutMs}ms`,
        options.signal,
      );
      listing.skills.push(...page.skills.map((skill) => toDescriptor(serverName, skill)));
      if (request.serverName) {
        if (page.nextCursor !== undefined) listing.nextCursor = page.nextCursor;
        if (page.ttlMs !== undefined) listing.ttlMs = page.ttlMs;
        if (page.cacheScope !== undefined) listing.cacheScope = page.cacheScope;
      }
    } catch (error) {
      listing.errors.push({
        serverName,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return listing;
}

export async function getMcpSkill(
  records: ReadonlyMap<string, McpServerRecord>,
  request: McpGetSkillRequest,
  options: McpCallToolOptions = {},
): Promise<McpGetSkillResult> {
  const { record, skills } = requireConnectedSkillRecord(records, request.serverName);
  if (!skills.supported) {
    throw new Error(`MCP server does not offer skills: ${request.serverName}`);
  }
  const timeoutMs = options.timeoutMs ?? record.config.timeoutMs ?? DEFAULT_MCP_TIMEOUT_MS;
  const result = await withTimeout(
    skills.get(request.uri),
    timeoutMs,
    `MCP skill ${request.serverName}/${request.uri} timed out after ${timeoutMs}ms`,
    options.signal,
  );
  return {
    skill: toDescriptor(request.serverName, result.skill),
    ...(result.ttlMs !== undefined ? { ttlMs: result.ttlMs } : {}),
    ...(result.cacheScope !== undefined ? { cacheScope: result.cacheScope } : {}),
  };
}

export async function readMcpSkillFile(
  records: ReadonlyMap<string, McpServerRecord>,
  request: McpReadSkillFileRequest,
  options: McpCallToolOptions = {},
): Promise<McpSkillFile> {
  const { record, skills } = requireConnectedSkillRecord(records, request.serverName);
  if (!skills.supported) {
    throw new Error(`MCP server does not offer skills: ${request.serverName}`);
  }
  if (request.skill.resources === "dynamic") {
    const targetUri = describeRequestedSkillUri(request.skill.uri, request.ref);
    throw new SkillVerificationError(
      "unlisted",
      targetUri,
      `MCP skill ${request.skill.uri} declares dynamic resources without static size/digest verification; verified read refused for ${targetUri}`,
    );
  }
  const timeoutMs = options.timeoutMs ?? record.config.timeoutMs ?? DEFAULT_MCP_TIMEOUT_MS;
  const file = await withTimeout(
    skills.read(toSdkSkill(request.skill), request.ref),
    timeoutMs,
    `MCP skill read ${request.serverName}/${request.ref ?? request.skill.uri} timed out after ${timeoutMs}ms`,
    options.signal,
  );
  if (file.verified !== true) {
    throw new SkillVerificationError(
      "unlisted",
      file.uri,
      `MCP skill file ${file.uri} failed digest verification; unverified payload cannot be returned`,
    );
  }
  return {
    uri: file.uri,
    ...(file.mimeType !== undefined ? { mimeType: file.mimeType } : {}),
    bytes: file.bytes,
    ...(file.text !== undefined ? { text: file.text } : {}),
    verified: true,
    ...(file.frontmatter !== undefined ? { frontmatter: file.frontmatter } : {}),
    ...(file.body !== undefined ? { body: file.body } : {}),
  };
}

export async function readMcpSkillDirectory(
  records: ReadonlyMap<string, McpServerRecord>,
  request: McpReadSkillDirectoryRequest,
  options: McpCallToolOptions = {},
): Promise<McpSkillDirectoryListing> {
  const { record, skills } = requireConnectedSkillRecord(records, request.serverName);
  if (!skills.supported || !skills.directoryRead) {
    return { supported: false, resources: [] };
  }
  const timeoutMs = options.timeoutMs ?? record.config.timeoutMs ?? DEFAULT_MCP_TIMEOUT_MS;
  const result = await withTimeout(
    skills.readDirectory(request.uri),
    timeoutMs,
    `MCP skill directory ${request.serverName}/${request.uri} timed out after ${timeoutMs}ms`,
    options.signal,
  );
  return {
    supported: true,
    resources: result.resources.map((entry) => ({
      uri: entry.uri,
      name: entry.name,
      ...(typeof entry.mimeType === "string" ? { mimeType: entry.mimeType } : {}),
      ...(typeof entry.title === "string" ? { title: entry.title } : {}),
      ...(typeof entry.description === "string" ? { description: entry.description } : {}),
      ...(typeof entry.size === "number" ? { size: entry.size } : {}),
    })),
    ...(result.ttlMs !== undefined ? { ttlMs: result.ttlMs } : {}),
    ...(result.cacheScope !== undefined ? { cacheScope: result.cacheScope } : {}),
  };
}
