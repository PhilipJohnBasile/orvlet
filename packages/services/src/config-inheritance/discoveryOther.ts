// Skills, MCP servers and listed-only items (commands, subagents, hooks, permissions) for config
// inheritance (specs/config-inheritance.md). MCP values are kept on the Host only; views carry
// the names of environment variables and headers, never their values, and nothing is expanded.

import { basename, join, relative } from "node:path";
import {
  INHERITED_ITEMS_PER_KIND_MAX,
  listInheritedMcpValueReferences,
  type DiscoveredInheritedItem,
  type InheritedScope,
  type InheritedTool,
} from "@orvlet/shared/config-inheritance";
import {
  frontmatterString,
  listFilesRecursive,
  listSubdirectories,
  readBoundedFile,
  splitFrontmatter,
  type BoundedFile,
} from "./discoveryFs.js";
import { displayPathFor, itemId, type TextDiscoveryContext } from "./discoveryText.js";

/** An MCP server entry as written in the source file. Never sent to the renderer. */
export type RawInheritedMcpServer =
  | { transport: "stdio"; command: string; args: string[]; env: Record<string, string> }
  | { transport: "http" | "sse"; url: string; headers: Record<string, string> };

function allowedRoot(context: TextDiscoveryContext, scope: InheritedScope): string {
  return scope === "user" ? context.homeDirectory : context.projectBoundary;
}

async function readOrReport(
  path: string,
  scope: InheritedScope,
  context: TextDiscoveryContext,
): Promise<BoundedFile | null> {
  try {
    return await readBoundedFile(path, { containRoot: allowedRoot(context, scope) });
  } catch (error) {
    context.diagnostics.push(
      `${displayPathFor(context, scope, path)} could not be read: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return null;
  }
}

async function listOrReport(
  run: () => Promise<string[]>,
  label: string,
  context: TextDiscoveryContext,
): Promise<string[]> {
  try {
    return await run();
  } catch (error) {
    context.diagnostics.push(`${label} could not be listed: ${error instanceof Error ? error.message : String(error)}`);
    return [];
  }
}

/** `<root>/*\/SKILL.md` skill folders. The name is the frontmatter `name`, else the folder name. */
export async function discoverSkills(
  tool: InheritedTool,
  scope: InheritedScope,
  root: string,
  context: TextDiscoveryContext,
): Promise<DiscoveredInheritedItem[]> {
  const items: DiscoveredInheritedItem[] = [];
  const directories = await listOrReport(() => listSubdirectories(root), displayPathFor(context, scope, root), context);
  for (const directory of directories.slice(0, INHERITED_ITEMS_PER_KIND_MAX)) {
    const skillPath = join(directory, "SKILL.md");
    const file = await readOrReport(skillPath, scope, context);
    if (!file) continue;
    const frontmatter = splitFrontmatter(file.text);
    const name = (frontmatterString(frontmatter.data, "name") ?? basename(directory)).slice(0, 512);
    const displayPath = displayPathFor(context, scope, skillPath);
    items.push({
      id: itemId(tool, scope, "skill", displayPath),
      tool,
      scope,
      kind: "skill",
      name,
      path: skillPath,
      displayPath,
      sizeBytes: file.sizeBytes,
      truncated: false,
      skillDirectory: directory,
    });
  }
  return items;
}

function stringRecord(value: unknown): Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const result: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === "string") result[key] = entry;
    else if (typeof entry === "number" || typeof entry === "boolean") result[key] = String(entry);
  }
  return result;
}

export function parseMcpServerEntry(value: unknown): RawInheritedMcpServer | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const entry = value as Record<string, unknown>;
  const type = typeof entry.type === "string" ? entry.type.toLowerCase() : undefined;
  if (typeof entry.url === "string" && entry.url.trim()) {
    return {
      transport: type === "sse" ? "sse" : "http",
      url: entry.url.trim(),
      headers: stringRecord(entry.headers),
    };
  }
  if (typeof entry.command === "string" && entry.command.trim() && (!type || type === "stdio")) {
    const args = Array.isArray(entry.args) ? entry.args.filter((arg): arg is string => typeof arg === "string") : [];
    return { transport: "stdio", command: entry.command.trim(), args, env: stringRecord(entry.env) };
  }
  return null;
}

/** Servers under `mcpServers` in a JSON file. */
export async function discoverMcpServers(
  tool: InheritedTool,
  scope: InheritedScope,
  path: string,
  context: TextDiscoveryContext,
  rawConfigs: Map<string, RawInheritedMcpServer>,
): Promise<DiscoveredInheritedItem[]> {
  const loaded = await readMcpJsonFile(path, scope, context, JSON.parse);
  if (!loaded) return [];
  const servers = (loaded.json as { mcpServers?: unknown } | null)?.mcpServers;
  if (!servers || typeof servers !== "object" || Array.isArray(servers)) return [];
  const entries = Object.entries(servers).map(([name, value]) => ({ name, raw: parseMcpServerEntry(value) }));
  return mcpServerItems(tool, scope, path, loaded.file, entries, context, rawConfigs);
}

async function readMcpJsonFile(
  path: string,
  scope: InheritedScope,
  context: TextDiscoveryContext,
  parse: (text: string) => unknown,
): Promise<{ file: BoundedFile; json: unknown } | null> {
  const file = await readOrReport(path, scope, context);
  if (!file) return null;
  const displayPath = displayPathFor(context, scope, path);
  if (file.truncated) {
    context.diagnostics.push(`${displayPath} is larger than the read limit and was skipped.`);
    return null;
  }
  try {
    return { file, json: parse(file.text) };
  } catch {
    context.diagnostics.push(`${displayPath} is not valid JSON.`);
    return null;
  }
}

function mcpServerItems(
  tool: InheritedTool,
  scope: InheritedScope,
  path: string,
  file: BoundedFile,
  entries: ReadonlyArray<{ name: string; raw: RawInheritedMcpServer | null; sourceDisabledReason?: string }>,
  context: TextDiscoveryContext,
  rawConfigs: Map<string, RawInheritedMcpServer>,
): DiscoveredInheritedItem[] {
  const displayPath = displayPathFor(context, scope, path);
  const items: DiscoveredInheritedItem[] = [];
  for (const { name, raw, sourceDisabledReason } of entries.slice(0, INHERITED_ITEMS_PER_KIND_MAX)) {
    const trimmedName = name.trim().slice(0, 512);
    if (!trimmedName) continue;
    if (!raw) {
      context.diagnostics.push(`${displayPath}: MCP server “${trimmedName}” has no command or URL and was skipped.`);
      continue;
    }
    const id = itemId(tool, scope, "mcpServer", displayPath, trimmedName);
    rawConfigs.set(id, raw);
    items.push({
      id,
      tool,
      scope,
      kind: "mcpServer",
      name: trimmedName,
      path,
      displayPath,
      sizeBytes: file.sizeBytes,
      truncated: false,
      ...(sourceDisabledReason ? { sourceDisabledReason } : {}),
      mcp:
        raw.transport === "stdio"
          ? {
              transport: "stdio",
              command: raw.command,
              args: raw.args,
              envKeys: Object.keys(raw.env).toSorted(),
              headerKeys: [],
              valueReferences: listInheritedMcpValueReferences(raw.env),
              sourceHash: file.sha256,
            }
          : {
              transport: raw.transport,
              url: raw.url,
              args: [],
              envKeys: [],
              headerKeys: Object.keys(raw.headers).toSorted(),
              valueReferences: listInheritedMcpValueReferences(raw.headers),
              sourceHash: file.sha256,
            },
    });
  }
  return items;
}

/**
 * Removes `//` and `/* *\/` comments and trailing commas from JSONC text, leaving strings (and
 * URLs inside them) untouched. OpenCode reads `opencode.json` and `opencode.jsonc` as JSONC.
 */
export function stripJsonComments(text: string): string {
  let result = "";
  let index = 0;
  while (index < text.length) {
    const char = text[index]!;
    if (char === '"') {
      let end = index + 1;
      while (end < text.length && text[end] !== '"') end += text[end] === "\\" ? 2 : 1;
      result += text.slice(index, end + 1);
      index = end + 1;
      continue;
    }
    if (char === "/" && text[index + 1] === "/") {
      while (index < text.length && text[index] !== "\n") index += 1;
      continue;
    }
    if (char === "/" && text[index + 1] === "*") {
      const end = text.indexOf("*/", index + 2);
      index = end < 0 ? text.length : end + 2;
      continue;
    }
    if (char === ",") {
      let next = index + 1;
      while (next < text.length && /\s/u.test(text[next]!)) next += 1;
      // A trailing comma before `}` or `]` is dropped; comments between them are not expected.
      if (text[next] === "}" || text[next] === "]") {
        index += 1;
        continue;
      }
    }
    result += char;
    index += 1;
  }
  return result;
}

/** OpenCode's `{env:NAME}` variable form, rewritten to the `${NAME}` form expanded at hand-off. */
function openCodeValue(value: string): string {
  return value.replace(/\{env:([A-Za-z_][A-Za-z0-9_]*)\}/gu, "$${$1}");
}

function openCodeRecord(value: unknown): Record<string, string> {
  return Object.fromEntries(Object.entries(stringRecord(value)).map(([key, entry]) => [key, openCodeValue(entry)]));
}

/** One entry of OpenCode's `mcp` object (`type: "local"` or `type: "remote"`). */
export function parseOpenCodeMcpServerEntry(value: unknown): RawInheritedMcpServer | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const entry = value as Record<string, unknown>;
  const type = typeof entry.type === "string" ? entry.type.toLowerCase() : undefined;
  if (type === "remote" && typeof entry.url === "string" && entry.url.trim()) {
    return { transport: "http", url: openCodeValue(entry.url.trim()), headers: openCodeRecord(entry.headers) };
  }
  if (type === "local" || type === undefined) {
    const command = Array.isArray(entry.command)
      ? entry.command.filter((part): part is string => typeof part === "string")
      : typeof entry.command === "string"
        ? [entry.command]
        : [];
    const [executable, ...args] = command.map(openCodeValue);
    if (!executable?.trim()) return null;
    return { transport: "stdio", command: executable.trim(), args, env: openCodeRecord(entry.environment) };
  }
  return null;
}

/** Servers under `mcp` in an OpenCode `opencode.json` / `opencode.jsonc` file. */
export async function discoverOpenCodeMcpServers(
  scope: InheritedScope,
  path: string,
  context: TextDiscoveryContext,
  rawConfigs: Map<string, RawInheritedMcpServer>,
): Promise<DiscoveredInheritedItem[]> {
  const loaded = await readMcpJsonFile(path, scope, context, (text) => JSON.parse(stripJsonComments(text)));
  if (!loaded) return [];
  const config = loaded.json as { mcp?: unknown; instructions?: unknown } | null;
  if (Array.isArray(config?.instructions) && config.instructions.length > 0) {
    context.diagnostics.push(
      `${displayPathFor(context, scope, path)} lists instruction files (${config.instructions
        .filter((entry): entry is string => typeof entry === "string")
        .slice(0, 5)
        .join(", ")}); Orvlet does not load them from OpenCode. Add them to AGENTS.md to use them.`,
    );
  }
  const servers = config?.mcp;
  if (!servers || typeof servers !== "object" || Array.isArray(servers)) return [];
  const entries = Object.entries(servers).map(([name, value]) => ({
    name,
    raw: parseOpenCodeMcpServerEntry(value),
    ...((value as { enabled?: unknown } | null)?.enabled === false
      ? { sourceDisabledReason: "Off: disabled in the OpenCode configuration" }
      : {}),
  }));
  return mcpServerItems("opencode", scope, path, loaded.file, entries, context, rawConfigs);
}

/** Slash commands and subagent definitions: listed with their source, never loaded. */
export async function discoverListedMarkdown(
  tool: InheritedTool,
  scope: InheritedScope,
  kind: "command" | "agent",
  root: string,
  context: TextDiscoveryContext,
): Promise<DiscoveredInheritedItem[]> {
  const files = await listOrReport(
    () => listFilesRecursive(root, [".md"], { maxDepth: kind === "command" ? 4 : 0, maxFiles: INHERITED_ITEMS_PER_KIND_MAX }),
    displayPathFor(context, scope, root),
    context,
  );
  const items: DiscoveredInheritedItem[] = [];
  for (const path of files) {
    const displayPath = displayPathFor(context, scope, path);
    const relativeName = relative(root, path).replace(/\\/gu, "/").replace(/\.md$/iu, "");
    let name = kind === "command" ? `/${relativeName.replace(/\//gu, ":")}` : relativeName;
    if (kind === "agent") {
      const file = await readOrReport(path, scope, context);
      const declared = file ? frontmatterString(splitFrontmatter(file.text).data, "name") : undefined;
      if (declared) name = declared;
    }
    items.push({
      id: itemId(tool, scope, kind, displayPath),
      tool,
      scope,
      kind,
      name: name.slice(0, 512),
      path,
      displayPath,
      sizeBytes: 0,
      truncated: false,
    });
  }
  return items;
}

/** Hooks and permission lists in a Claude Code settings file: listed read-only, never used. */
export async function discoverClaudeSettings(
  scope: InheritedScope,
  path: string,
  context: TextDiscoveryContext,
): Promise<DiscoveredInheritedItem[]> {
  const file = await readOrReport(path, scope, context);
  if (!file) return [];
  const displayPath = displayPathFor(context, scope, path);
  let json: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(file.text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return [];
    json = parsed as Record<string, unknown>;
  } catch {
    context.diagnostics.push(`${displayPath} is not valid JSON.`);
    return [];
  }
  const items: DiscoveredInheritedItem[] = [];
  const hooks = json.hooks;
  if (hooks && typeof hooks === "object" && !Array.isArray(hooks)) {
    const lines: string[] = [];
    for (const [event, groups] of Object.entries(hooks)) {
      for (const group of Array.isArray(groups) ? groups : []) {
        const matcher = typeof group?.matcher === "string" && group.matcher ? ` [${group.matcher}]` : "";
        for (const hook of Array.isArray(group?.hooks) ? group.hooks : []) {
          if (typeof hook?.command === "string") lines.push(`${event}${matcher}: ${hook.command}`);
        }
      }
    }
    if (lines.length > 0) {
      items.push({
        id: itemId("claude", scope, "hook", displayPath),
        tool: "claude",
        scope,
        kind: "hook",
        name: `Hooks (${lines.length})`,
        path,
        displayPath,
        sizeBytes: file.sizeBytes,
        truncated: false,
        detail: lines.join("\n").slice(0, 8192),
      });
    }
  }
  const permissions = json.permissions;
  if (permissions && typeof permissions === "object" && !Array.isArray(permissions)) {
    const lines: string[] = [];
    for (const key of ["allow", "ask", "deny"]) {
      const list = (permissions as Record<string, unknown>)[key];
      if (Array.isArray(list) && list.length > 0) {
        lines.push(`${key}: ${list.filter((entry) => typeof entry === "string").join(", ")}`);
      }
    }
    if (lines.length > 0) {
      items.push({
        id: itemId("claude", scope, "permissions", displayPath),
        tool: "claude",
        scope,
        kind: "permissions",
        name: "Permission rules",
        path,
        displayPath,
        sizeBytes: file.sizeBytes,
        truncated: false,
        detail: lines.join("\n").slice(0, 8192),
      });
    }
  }
  return items;
}
