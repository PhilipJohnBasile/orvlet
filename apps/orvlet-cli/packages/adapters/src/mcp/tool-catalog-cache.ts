// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Cross-session in-memory stdio MCP tool-catalog cache (specs/mcp-list-caching.md, row 3322)
// plus shared pool wait/snapshot projection helpers.

import { createHash } from "node:crypto";
import { stat as fsStat } from "node:fs/promises";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import type {
  JsonSchema,
  McpServerConfig,
  McpServerStatus,
  McpStdioServerConfig,
  McpToolDescriptor,
} from "@orvlet/contracts";
import type { ShellEnvironmentPolicy } from "@orvlet/shared/shell-environment";
import { buildMcpStdioEnv, type NetworkEgressEnvPolicy } from "./network.js";

export const MCP_TOOL_CATALOG_DEFAULT_CAPACITY = 32;
export const MCP_TOOL_CATALOG_DEFAULT_MAX_ENTRY_BYTES = 2 * 1024 * 1024;
export const MCP_TOOL_CATALOG_DEFAULT_MAX_TOTAL_BYTES = 16 * 1024 * 1024;
export const MCP_TOOL_CATALOG_DEFAULT_TTL_MS = 30 * 60 * 1_000;

export interface BinaryFileStat { isFile(): boolean; mtimeMs: number; size: number; }
export interface ResolvedBinaryEntryFingerprint { path: string; mtimeMs: number; size: number; }
export interface StdioBinaryFingerprint {
  binary: ResolvedBinaryEntryFingerprint | null;
  script: ResolvedBinaryEntryFingerprint | null;
}

export interface McpCatalogToolDescriptor {
  serverName: string;
  toolName: string;
  name?: string;
  description?: string;
  inputSchema: JsonSchema;
  outputSchema?: JsonSchema;
  alwaysLoad?: boolean;
  visibility?: Array<"model" | "app">;
  cached: true;
}

export interface McpServerToolSnapshot {
  status: McpServerStatus;
  tools?: readonly McpToolDescriptor[];
  toolsVersion?: string;
}

export interface McpToolCatalogScope {
  servers: Record<string, McpServerConfig>;
  workingDirectory?: string;
  workspaceIdentity?: string;
}

export interface McpToolCatalogLookupResult {
  byServer: Record<string, McpCatalogToolDescriptor[]>;
  status: "complete" | "incomplete";
}

export interface McpToolCatalogPublication {
  lookup: McpToolCatalogLookupResult;
  publish(snapshot: Readonly<Record<string, McpServerToolSnapshot>>): void;
  invalidate(names?: readonly string[]): void;
}

export interface McpToolCatalogStats {
  entries: number;
  totalBytes: number;
  capacity: number;
  maxTotalBytes: number;
}

export interface McpToolCatalogCache {
  prepare(
    scope: McpToolCatalogScope,
    binaryFingerprints?: Readonly<Record<string, StdioBinaryFingerprint>>,
  ): McpToolCatalogPublication;
  prepareAsync(scope: McpToolCatalogScope): Promise<McpToolCatalogPublication>;
  stats(): McpToolCatalogStats;
  clear(): void;
}

export interface InMemoryMcpToolCatalogOptions {
  capacity?: number;
  maxEntryBytes?: number;
  maxTotalBytes?: number;
  now?: () => number;
  platform?: NodeJS.Platform | string;
  ttlMs?: number;
  env?: NodeJS.ProcessEnv;
  network?: NetworkEgressEnvPolicy;
  environmentPolicy?: ShellEnvironmentPolicy;
  statFn?: (path: string) => Promise<BinaryFileStat | undefined>;
}

interface CatalogEntry { bytes: number; publishedAt: number; tools: McpCatalogToolDescriptor[]; }
interface PreparedServer { cacheKey?: string; name: string; }

const INTERPRETER_BASENAMES = new Set([
  "node", "nodejs", "tsx", "ts-node", "bun", "deno", "python", "python3", "ruby", "perl", "bash", "sh", "zsh",
]);

export function createInMemoryMcpToolCatalog(options: InMemoryMcpToolCatalogOptions = {}): McpToolCatalogCache {
  const capacity = Math.max(1, Math.floor(options.capacity ?? MCP_TOOL_CATALOG_DEFAULT_CAPACITY));
  const maxEntryBytes = Math.max(1, Math.floor(options.maxEntryBytes ?? MCP_TOOL_CATALOG_DEFAULT_MAX_ENTRY_BYTES));
  const maxTotalBytes = Math.max(1, Math.floor(options.maxTotalBytes ?? MCP_TOOL_CATALOG_DEFAULT_MAX_TOTAL_BYTES));
  const now = options.now ?? Date.now;
  const platform = options.platform ?? process.platform;
  const ttlMs = Math.max(0, Math.floor(options.ttlMs ?? MCP_TOOL_CATALOG_DEFAULT_TTL_MS));
  const statFn = options.statFn ?? ((path: string) => fsStat(path).catch(() => undefined));

  const entries = new Map<string, CatalogEntry>();
  let totalBytes = 0;

  const remove = (key: string): void => {
    const existing = entries.get(key);
    if (!existing) return;
    totalBytes -= existing.bytes;
    entries.delete(key);
  };

  const pruneExpired = (): void => {
    const current = now();
    for (const [key, entry] of entries) {
      if (current - entry.publishedAt > ttlMs) remove(key);
    }
  };

  const lookup = (servers: readonly PreparedServer[]): McpToolCatalogLookupResult => {
    const byServer: Record<string, McpCatalogToolDescriptor[]> = {};
    let complete = true;
    for (const server of servers) {
      const key = server.cacheKey;
      const entry = key ? entries.get(key) : undefined;
      if (!key || !entry) { complete = false; continue; }
      if (now() - entry.publishedAt > ttlMs) { remove(key); complete = false; continue; }
      entries.delete(key);
      entries.set(key, entry);
      byServer[server.name] = cloneCatalogTools(entry.tools);
    }
    return { byServer, status: complete ? "complete" : "incomplete" };
  };

  const publishEntries = (
    servers: readonly PreparedServer[],
    invalidated: ReadonlySet<string>,
    snapshot: Readonly<Record<string, McpServerToolSnapshot>>,
    published: Map<string, string>,
  ): void => {
    pruneExpired();
    for (const server of servers) {
      const key = server.cacheKey;
      if (!key || invalidated.has(key)) continue;
      const row = snapshot[server.name];
      if (!row) continue;
      const status = row.status.status;
      if (status === "connecting" || (status === "connected" && row.toolsVersion === undefined)) continue;
      const version = JSON.stringify([status, row.toolsVersion]);
      if (published.get(server.name) === version) continue;
      published.set(server.name, version);

      if (status === "failed" || status === "disabled" || status === "disconnected" || status === "untrusted") {
        remove(key);
        continue;
      }
      if (status !== "connected") continue;
      const tools = sanitizeCatalogTools(row.tools ?? []);
      const bytes = Buffer.byteLength(JSON.stringify(tools), "utf8");
      if (bytes > maxEntryBytes || bytes > maxTotalBytes) { remove(key); continue; }
      remove(key);
      entries.set(key, { bytes, publishedAt: now(), tools });
      totalBytes += bytes;
      while (entries.size > capacity || totalBytes > maxTotalBytes) {
        const oldest = entries.keys().next().value;
        if (typeof oldest !== "string") break;
        remove(oldest);
      }
    }
  };

  const buildPublication = (servers: readonly PreparedServer[]): McpToolCatalogPublication => {
    const result = lookup(servers);
    const invalidated = new Set<string>();
    const published = new Map<string, string>();
    return {
      lookup: result,
      publish(snapshot) {
        for (const [name, row] of Object.entries(snapshot)) {
          const s = row.status.status;
          if (s === "failed" || s === "disabled" || s === "disconnected" || s === "untrusted") {
            delete result.byServer[name];
          }
        }
        publishEntries(servers, invalidated, snapshot, published);
      },
      invalidate(names) {
        for (const server of servers) {
          const key = server.cacheKey;
          if (!key || (names && !names.includes(server.name))) continue;
          remove(key);
          invalidated.add(key);
          delete result.byServer[server.name];
        }
      },
    };
  };

  const baseEnv = () => buildMcpStdioEnv({ env: options.env ?? process.env, network: options.network, environmentPolicy: options.environmentPolicy });

  return {
    prepare(scope, binaryFingerprints) {
      const sanitizedEnv = baseEnv();
      const servers: PreparedServer[] = Object.entries(scope.servers)
        .filter(([, config]) => config.enabled !== false)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([name, config]) => ({
          name,
          cacheKey: config.type === "stdio"
            ? computeStdioToolCatalogKey({ serverName: name, config, scope, platform, sanitizedBaseEnv: sanitizedEnv, binaryFingerprint: binaryFingerprints?.[name] })
            : undefined,
        }));
      return buildPublication(servers);
    },
    async prepareAsync(scope) {
      const sanitizedEnv = baseEnv();
      const enabled = Object.entries(scope.servers).filter(([, c]) => c.enabled !== false).sort(([a], [b]) => a.localeCompare(b));
      const servers = await Promise.all(
        enabled.map(async ([name, config]): Promise<PreparedServer> =>
          config.type !== "stdio"
            ? { name }
            : { name, cacheKey: await computeStdioToolCatalogKeyAsync({ serverName: name, config, scope, platform, sanitizedBaseEnv: sanitizedEnv, statFn }) },
        ),
      );
      return buildPublication(servers);
    },
    stats() {
      pruneExpired();
      return { entries: entries.size, totalBytes, capacity, maxTotalBytes };
    },
    clear() { entries.clear(); totalBytes = 0; },
  };
}

export async function resolveBinaryFingerprint(input: {
  command: string;
  args?: readonly string[];
  cwd: string;
  env?: Readonly<Record<string, string>>;
  statFn?: (path: string) => Promise<BinaryFileStat | undefined>;
}): Promise<StdioBinaryFingerprint> {
  const statFn = input.statFn ?? ((path: string) => fsStat(path).catch(() => undefined));
  const binary = await statExecutable(input.command, input.cwd, input.env, statFn);
  const script = await statLocalScriptArgument(input.command, input.args ?? [], input.cwd, statFn);
  return { binary, script };
}

export async function computeStdioToolCatalogKeyAsync(input: {
  serverName: string;
  config: McpStdioServerConfig;
  scope: Pick<McpToolCatalogScope, "workingDirectory" | "workspaceIdentity">;
  platform?: NodeJS.Platform | string;
  sanitizedBaseEnv?: Record<string, string>;
  env?: NodeJS.ProcessEnv;
  network?: NetworkEgressEnvPolicy;
  environmentPolicy?: ShellEnvironmentPolicy;
  statFn?: (path: string) => Promise<BinaryFileStat | undefined>;
}): Promise<string> {
  const workingDirectory = input.scope.workingDirectory?.trim() || process.cwd();
  const serverCwd = input.config.cwd ? resolve(workingDirectory, input.config.cwd) : workingDirectory;
  const sanitizedBaseEnv =
    input.sanitizedBaseEnv ??
    buildMcpStdioEnv({ env: input.env ?? process.env, network: input.network, environmentPolicy: input.environmentPolicy });
  const binaryFingerprint = await resolveBinaryFingerprint({
    command: input.config.command,
    args: input.config.args,
    cwd: serverCwd,
    env: { ...sanitizedBaseEnv, ...input.config.env },
    statFn: input.statFn,
  });
  return computeStdioToolCatalogKey({ serverName: input.serverName, config: input.config, scope: input.scope, platform: input.platform, sanitizedBaseEnv, binaryFingerprint });
}

export function computeStdioToolCatalogKey(input: {
  serverName: string;
  config: McpStdioServerConfig;
  scope: Pick<McpToolCatalogScope, "workingDirectory" | "workspaceIdentity">;
  platform?: NodeJS.Platform | string;
  sanitizedBaseEnv: Record<string, string>;
  binaryFingerprint?: StdioBinaryFingerprint;
}): string {
  const platform = input.platform ?? process.platform;
  const workingDirectory = input.scope.workingDirectory?.trim() || process.cwd();
  const serverCwd = input.config.cwd ? resolve(workingDirectory, input.config.cwd) : workingDirectory;
  const workspaceKey = input.scope.workspaceIdentity?.trim() || workingDirectory;
  const sandbox = input.config.sandbox
    ? { mode: input.config.sandbox.mode, network: input.config.sandbox.network ?? "off", writableFolders: [...(input.config.sandbox.writableFolders ?? [])].sort() }
    : null;
  return createHash("sha256")
    .update(
      stableStringify({
        version: "orvlet-mcp-stdio-catalog-v1",
        serverName: input.serverName,
        workspaceKey,
        command: isPathLike(input.config.command) ? resolve(serverCwd, input.config.command) : input.config.command,
        args: input.config.args ?? [],
        cwd: serverCwd,
        env: normalizeEnv({ ...input.sanitizedBaseEnv, ...input.config.env }, platform),
        sandbox,
        binaryFingerprint: input.binaryFingerprint ?? null,
        isolation: input.config.isolation ?? "session",
        protocolVersion: input.config.protocolVersion ?? "auto",
        timeoutMs: input.config.timeoutMs,
        toolTimeoutMs: input.config.toolTimeoutMs,
        enabledTools: input.config.enabledTools ? [...input.config.enabledTools].sort() : undefined,
        disabledTools: input.config.disabledTools ? [...input.config.disabledTools].sort() : undefined,
        alwaysLoadTools: input.config.alwaysLoadTools,
        maxOutputTokens: input.config.maxOutputTokens,
        toolMaxOutputTokens: input.config.toolMaxOutputTokens,
        autoApproveReadOnly: input.config.autoApproveReadOnly,
        exposeFlaggedTools: input.config.exposeFlaggedTools,
      }),
    )
    .digest("hex");
}

/** Merges display-only cached descriptors strictly into `connecting` servers with no live tools. */
export function mergeCatalogIntoSnapshot(
  raw: Record<string, McpServerToolSnapshot>,
  publication: McpToolCatalogPublication | undefined,
): Record<string, McpServerToolSnapshot> {
  if (!publication) return raw;
  const merged: Record<string, McpServerToolSnapshot> = { ...raw };
  for (const [serverName, row] of Object.entries(raw)) {
    const cached = publication.lookup.byServer[serverName];
    if (row.status.status === "connecting" && (!row.tools || row.tools.length === 0) && cached?.length) {
      merged[serverName] = { ...row, tools: cached as unknown as McpToolDescriptor[] };
    }
  }
  return merged;
}

/** Awaits `work` racing against `signal`, swallowing rejections on abandoned shared promises. */
export async function awaitWithAbortSignal<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  work.catch(() => undefined);
  let abortHandler: (() => void) | undefined;
  try {
    const value = await Promise.race([
      work,
      new Promise<never>((_resolve, reject) => {
        abortHandler = () => reject(signal.reason instanceof Error ? signal.reason : new Error("MCP wait aborted"));
        signal.addEventListener("abort", abortHandler, { once: true });
      }),
    ]);
    signal.throwIfAborted();
    return value;
  } finally {
    if (abortHandler) signal.removeEventListener("abort", abortHandler);
  }
}

async function statExecutable(
  command: string,
  cwd: string,
  env: Readonly<Record<string, string>> | undefined,
  statFn: (path: string) => Promise<BinaryFileStat | undefined>,
): Promise<ResolvedBinaryEntryFingerprint | null> {
  if (isPathLike(command)) return statRegularFile(resolve(cwd, command), statFn);
  for (const dir of (env?.PATH ?? env?.Path ?? "").split(delimiter)) {
    if (!dir) continue;
    const found = await statRegularFile(join(dir, command), statFn);
    if (found) return found;
  }
  return null;
}

async function statLocalScriptArgument(
  command: string,
  args: readonly string[],
  cwd: string,
  statFn: (path: string) => Promise<BinaryFileStat | undefined>,
): Promise<ResolvedBinaryEntryFingerprint | null> {
  const baseName = command.split(/[\\/]/u).at(-1)?.toLowerCase() ?? "";
  if (!INTERPRETER_BASENAMES.has(baseName)) return null;
  for (const arg of args) {
    if (!arg || arg.startsWith("-")) continue;
    return await statRegularFile(resolve(cwd, arg), statFn);
  }
  return null;
}

async function statRegularFile(
  filePath: string,
  statFn: (path: string) => Promise<BinaryFileStat | undefined>,
): Promise<ResolvedBinaryEntryFingerprint | null> {
  const info = await statFn(filePath).catch(() => undefined);
  return info?.isFile() ? { path: filePath, mtimeMs: Math.trunc(info.mtimeMs), size: info.size } : null;
}

function isPathLike(command: string): boolean {
  return isAbsolute(command) || command.includes("/") || command.includes("\\");
}

function normalizeEnv(env: Readonly<Record<string, string | undefined>>, platform: NodeJS.Platform | string): Array<[string, string]> {
  return Object.entries(env)
    .filter((entry): entry is [string, string] => typeof entry[1] === "string")
    .map(([key, value]): [string, string] => [platform === "win32" ? key.toUpperCase() : key, value])
    .sort(([a], [b]) => a.localeCompare(b));
}

function sanitizeCatalogTools(descriptors: readonly McpToolDescriptor[]): McpCatalogToolDescriptor[] {
  return descriptors.map((d) => ({
    serverName: d.serverName,
    toolName: d.toolName,
    ...(d.name ? { name: d.name } : {}),
    ...(d.description ? { description: d.description } : {}),
    inputSchema: cloneJson(d.inputSchema),
    ...(d.outputSchema ? { outputSchema: cloneJson(d.outputSchema) } : {}),
    ...(typeof d.alwaysLoad === "boolean" ? { alwaysLoad: d.alwaysLoad } : {}),
    ...(d.ui?.visibility ? { visibility: [...d.ui.visibility] } : {}),
    cached: true,
  }));
}

function cloneCatalogTools(tools: readonly McpCatalogToolDescriptor[]): McpCatalogToolDescriptor[] {
  return tools.map((t) => ({
    ...t,
    inputSchema: cloneJson(t.inputSchema),
    ...(t.outputSchema ? { outputSchema: cloneJson(t.outputSchema) } : {}),
    ...(t.visibility ? { visibility: [...t.visibility] } : {}),
  }));
}

function cloneJson<T>(value: T): T { return JSON.parse(JSON.stringify(value)) as T; }

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const rec = value as Record<string, unknown>;
  return `{${Object.keys(rec).sort().filter((k) => rec[k] !== undefined).map((k) => `${JSON.stringify(k)}:${stableStringify(rec[k])}`).join(",")}}`;
}
