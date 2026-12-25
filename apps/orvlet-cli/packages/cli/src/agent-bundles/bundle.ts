// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// `.orvletagent` bundles (specs/shared-agent-bundles.md, "Bundle format"): a signed manifest with
// the agent profile, its declared tool scope and credential-free MCP server templates.
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { parseAgentProfileFromMarkdown, type AgentProfile } from "@orvlet/core";
import { SECRET_REDACTION_MARKER, redactSecretText } from "@orvlet/shared/secret-text-redaction";
import { mcpConfigLocation, readScopeServers, resolveHome, type McpServerRecord } from "../mcp-config/config-files.js";
import { DomainError } from "../domain-workspace/store.js";
import { storageRoot } from "../domain-workspace/os-cipher.js";
import { canonicalJson, signDocument, verifyDocument, type Identity, type SignatureBlock } from "./identity.js";

export const BUNDLE_PURPOSE = "orvlet-agent-bundle:v1";
export const MAX_BUNDLE_BYTES = 1024 * 1024;
export const NAME_PATTERN = /^[A-Za-z0-9_-]{1,64}$/u;
const VERSION_PATTERN = /^(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})$/u;

export interface CredentialRequirement {
  kind: "env" | "header";
  name: string;
}
export interface ServerRequirement {
  name: string;
  type: "stdio" | "http" | "sse";
  command?: string;
  args?: string[];
  url?: string;
  credentials: CredentialRequirement[];
}
export interface ToolScope {
  tools?: string[];
  disallowedTools?: string[];
  mcpServers?: string[];
  skills?: string[];
  permissionMode?: string;
  defaultPermissionMode?: string;
}
export interface BundleManifest {
  name: string;
  version: string;
  description: string;
  createdAt: string;
  profile: string;
  toolScope: ToolScope;
  requires: { mcpServers: ServerRequirement[] };
}
export interface AgentBundle {
  format: "orvlet-agent-bundle";
  version: 1;
  manifest: BundleManifest;
  signature: SignatureBlock;
}

export function parseVersion(version: string): [number, number, number] {
  const m = VERSION_PATTERN.exec(version);
  if (!m) throw new DomainError("invalid_input", `Version ${version} must be MAJOR.MINOR.PATCH.`);
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

export function compareVersions(a: string, b: string): number {
  const x = parseVersion(a);
  const y = parseVersion(b);
  for (let i = 0; i < 3; i += 1) if (x[i] !== y[i]) return x[i]! - y[i]!;
  return 0;
}

export function parseProfile(markdown: string, name?: string): AgentProfile {
  const { profile, diagnostic } = parseAgentProfileFromMarkdown({ content: markdown, source: "user" });
  if (!profile) throw new DomainError("invalid_input", `The agent profile does not parse: ${diagnostic?.message ?? "unknown problem"}.`);
  if (name !== undefined && profile.name !== name) throw new DomainError("invalid_input", `The profile is named ${profile.name}, not ${name}.`);
  if (!NAME_PATTERN.test(profile.name)) throw new DomainError("invalid_input", `Agent name ${profile.name} must match ${NAME_PATTERN.source}.`);
  return profile;
}

const list = (value: readonly string[] | undefined): string[] | undefined => (value === undefined ? undefined : [...value]);

export function toolScopeOf(profile: AgentProfile): ToolScope {
  const scope: ToolScope = {
    tools: list(profile.tools),
    disallowedTools: list(profile.disallowedTools),
    mcpServers: list(profile.mcpServers),
    skills: list(profile.skills),
    permissionMode: profile.permissionMode,
    defaultPermissionMode: profile.defaultPermissionMode,
  };
  return JSON.parse(JSON.stringify(scope)) as ToolScope;
}

/** True when `next` lets the agent use something `previous` did not. */
export function scopeWidens(previous: BundleManifest, next: BundleManifest): string[] {
  const reasons: string[] = [];
  const a = previous.toolScope;
  const b = next.toolScope;
  const isAll = (tools: string[] | undefined) => tools === undefined || tools.includes("*");
  if (!isAll(a.tools) && (isAll(b.tools) || b.tools!.some((t) => !a.tools!.includes(t)))) reasons.push("more tools");
  if ((a.disallowedTools ?? []).some((t) => !(b.disallowedTools ?? []).includes(t))) reasons.push("fewer hidden tools");
  const servers = (m: BundleManifest) => m.requires.mcpServers.map((s) => s.name);
  if (servers(next).some((s) => !servers(previous).includes(s))) reasons.push("new MCP servers");
  for (const s of next.requires.mcpServers) {
    const old = previous.requires.mcpServers.find((o) => o.name === s.name);
    if (old && (old.command !== s.command || old.url !== s.url || JSON.stringify(old.args ?? []) !== JSON.stringify(s.args ?? []))) {
      reasons.push(`a different ${s.name} server`);
    }
  }
  if (b.permissionMode !== undefined && b.permissionMode !== "plan" && a.permissionMode !== b.permissionMode) reasons.push("a permission mode");
  const rank = (m: string | undefined) => (m === "full" ? 3 : m === "edit" ? 2 : m === "ask" ? 1 : 0);
  if (rank(b.defaultPermissionMode) > rank(a.defaultPermissionMode)) reasons.push("a wider default permission mode");
  return reasons;
}

function serverTemplate(record: McpServerRecord): ServerRequirement {
  const entry = record.entry;
  const credentials: CredentialRequirement[] = [];
  if (typeof entry.command === "string") {
    const env = entry.env && typeof entry.env === "object" ? Object.keys(entry.env as object) : [];
    for (const name of env.sort()) credentials.push({ kind: "env", name });
    const args = Array.isArray(entry.args) ? entry.args.map(String) : undefined;
    return { name: record.name, type: "stdio", command: entry.command, ...(args?.length ? { args } : {}), credentials };
  }
  if (typeof entry.url === "string") {
    const headers = entry.headers && typeof entry.headers === "object" ? Object.keys(entry.headers as object) : [];
    for (const name of headers.sort()) credentials.push({ kind: "header", name });
    const type = entry.type === "sse" ? "sse" : "http";
    return { name: record.name, type, url: entry.url, credentials };
  }
  throw new DomainError("invalid_input", `The MCP server ${record.name} has neither a command nor a URL.`);
}

/** Every environment and header value of the user's configured MCP servers (user and project scope). */
export async function configuredSecretValues(env: NodeJS.ProcessEnv, cwd: string): Promise<string[]> {
  const values: string[] = [];
  for (const record of await configuredServers(env, cwd)) {
    for (const key of ["env", "headers"] as const) {
      const map = record.entry[key];
      if (map && typeof map === "object") for (const v of Object.values(map as Record<string, unknown>)) if (typeof v === "string" && v.length >= 4) values.push(v);
    }
  }
  return values;
}

export async function configuredServers(env: NodeJS.ProcessEnv, cwd: string): Promise<McpServerRecord[]> {
  const home = resolveHome(env);
  const user = await readScopeServers(mcpConfigLocation("user", home, cwd));
  const project = await readScopeServers(mcpConfigLocation("project", home, cwd)).catch(() => []);
  return [...user, ...project.filter((p) => !user.some((u) => u.name === p.name))];
}

/** Finds `<name>` in the user agents folder, then the project's `.orvlet/agents`. */
export async function findProfileFile(env: NodeJS.ProcessEnv, cwd: string, name: string): Promise<{ path: string; text: string }> {
  for (const dir of [join(storageRoot(env), "agents"), join(cwd, ".orvlet", "agents")]) {
    let files: string[] = [];
    try {
      files = (await readdir(dir)).filter((f) => f.endsWith(".md")).sort();
    } catch {
      continue;
    }
    for (const file of files) {
      const path = join(dir, file);
      const text = await readFile(path, "utf8");
      const { profile } = parseAgentProfileFromMarkdown({ content: text, source: "user" });
      if (profile?.name === name) return { path, text };
    }
  }
  throw new DomainError("not_found", `No agent profile named ${name} in ${join(storageRoot(env), "agents")} or the project's .orvlet/agents.`);
}

export async function packBundle(input: { env: NodeJS.ProcessEnv; cwd: string; identity: Identity; name: string; version: string }): Promise<AgentBundle> {
  parseVersion(input.version);
  const { text } = await findProfileFile(input.env, input.cwd, input.name);
  const profile = parseProfile(text, input.name);
  const servers = await configuredServers(input.env, input.cwd);
  const requires: ServerRequirement[] = [];
  for (const name of profile.mcpServers ?? []) {
    const record = servers.find((s) => s.name === name);
    if (!record) throw new DomainError("refused", `The profile needs the MCP server ${name}, which is not configured here. Configure it first (orvlet mcp add).`);
    requires.push(serverTemplate(record));
  }
  const manifest: BundleManifest = {
    name: profile.name,
    version: input.version,
    description: profile.description,
    createdAt: new Date().toISOString(),
    profile: text,
    toolScope: toolScopeOf(profile),
    requires: { mcpServers: requires },
  };
  await assertNoCredentials(manifest, input.env, input.cwd);
  return { format: "orvlet-agent-bundle", version: 1, manifest, signature: signDocument(input.identity, BUNDLE_PURPOSE, manifest) };
}

const markers = (text: string) => text.split(SECRET_REDACTION_MARKER).length - 1;
/** Secret-like values (tokens, keys, `key=value` secrets) the shared redaction finds; home paths are not counted. */
export const secretFindings = (text: string): number => Math.max(0, markers(redactSecretText(text)) - markers(text));

/** Refuses a manifest through which a credential could travel (the message names the field, never the value). */
export async function assertNoCredentials(manifest: BundleManifest, env: NodeJS.ProcessEnv, cwd: string): Promise<void> {
  const fields: [string, string][] = [
    ["the profile", manifest.profile],
    ["the description", manifest.description],
    ...manifest.requires.mcpServers.flatMap((s): [string, string][] => [
      [`the ${s.name} command`, s.command ?? ""],
      [`the ${s.name} arguments`, (s.args ?? []).join(" ")],
      [`the ${s.name} URL`, s.url ?? ""],
    ]),
  ];
  const secrets = await configuredSecretValues(env, cwd);
  for (const [field, text] of fields) {
    if (secrets.some((value) => text.includes(value))) {
      throw new DomainError("refused", `${field} contains the value of one of your MCP credentials; it would travel with the bundle. Remove it first.`);
    }
    if (secretFindings(text) > 0) {
      throw new DomainError("refused", `${field} contains a secret-like value; it would travel with the bundle. Remove it first.`);
    }
  }
}

/** Parses and verifies a bundle; also re-derives its tool scope from the profile it carries. */
export function verifyBundle(bytes: Uint8Array | string, what = "This bundle"): AgentBundle {
  const text = typeof bytes === "string" ? bytes : Buffer.from(bytes).toString("utf8");
  if (Buffer.byteLength(text) > MAX_BUNDLE_BYTES) throw new DomainError("invalid_input", `${what} is larger than 1 MiB.`);
  let parsed: AgentBundle;
  try {
    parsed = JSON.parse(text) as AgentBundle;
  } catch {
    throw new DomainError("invalid_input", `${what} is not an Orvlet agent bundle.`);
  }
  if (parsed?.format !== "orvlet-agent-bundle" || parsed.version !== 1 || !parsed.manifest) {
    throw new DomainError("invalid_input", `${what} is not an Orvlet agent bundle.`);
  }
  verifyDocument(BUNDLE_PURPOSE, parsed.manifest, parsed.signature, what);
  const m = parsed.manifest;
  parseVersion(m.version);
  const profile = parseProfile(m.profile, m.name);
  if (canonicalJson(toolScopeOf(profile)) !== canonicalJson(m.toolScope)) {
    throw new DomainError("invalid_input", `${what} declares a tool scope that differs from its own profile.`);
  }
  const needed = profile.mcpServers ?? [];
  const declared = (m.requires?.mcpServers ?? []).map((s) => s.name);
  if (needed.length !== declared.length || needed.some((n) => !declared.includes(n))) {
    throw new DomainError("invalid_input", `${what} declares MCP servers that differ from its own profile.`);
  }
  return parsed;
}
