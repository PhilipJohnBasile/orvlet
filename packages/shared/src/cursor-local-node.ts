/**
 * Read-only on-disk discovery of Cursor MCP server and plugin configurations
 * (row 3109; specs/cursor-local-agent-row3109.md).
 *
 * Security invariants:
 * - Reads ONLY `~/.cursor/mcp.json`, `<workspace>/.cursor/mcp.json`, `~/.cursor/plugins/*`,
 *   and `<workspace>/.cursor/plugins/*`. Never reads Cursor authentication/session/token files.
 * - Workspace paths are symlink-contained via `realPathStaysInside`.
 * - Secret values in `env`, `headers`, URLs, and command arguments are strictly withheld; only
 *   key names, sanitized transport metadata, and honest configuration status are returned.
 */
import { lstat, readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { realPathStaysInside, realpathOrUndefined } from "./node/realPathContainment.js";
import {
  CURSOR_CONFIG_MAX_DIAGNOSTICS,
  CURSOR_CONFIG_MAX_FILE_BYTES,
  CURSOR_CONFIG_MAX_MCP_SERVERS,
  CURSOR_CONFIG_MAX_PLUGINS,
  sanitizeCursorMcpUrl,
  type CursorDiskConfigSummary,
  type CursorMcpServerSummary,
  type CursorPluginSummary,
} from "./cursor-local.js";

export interface DiscoverCursorDiskConfigInput {
  workspacePath?: string;
  homeDirectory?: string;
  env?: Readonly<Record<string, string | undefined>>;
}

const SENSITIVE_ARG_PATTERN =
  /(?:--?(?:api[-_]?key|token|secret|password|passwd|auth|bearer|header|key)|[A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD|AUTH)=)/iu;

function pushDiagnostic(diagnostics: string[], message: string): void {
  if (diagnostics.length >= CURSOR_CONFIG_MAX_DIAGNOSTICS) return;
  diagnostics.push(message.slice(0, 500));
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function trimmedString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

async function readBoundedTextFile(
  filePath: string,
  containRoot: string | undefined,
  displayPath: string,
  diagnostics: string[],
): Promise<string | null> {
  try {
    const linkInfo = await lstat(filePath);
    if (!linkInfo.isFile() && !linkInfo.isSymbolicLink()) return null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    pushDiagnostic(diagnostics, `${displayPath} could not be accessed.`);
    return null;
  }
  if (containRoot && !(await realPathStaysInside(containRoot, filePath))) {
    pushDiagnostic(diagnostics, `${displayPath} links outside the project and was skipped.`);
    return null;
  }
  try {
    const info = await stat(filePath);
    if (!info.isFile()) return null;
    if (info.size > CURSOR_CONFIG_MAX_FILE_BYTES) {
      pushDiagnostic(diagnostics, `${displayPath} exceeds the ${Math.round(CURSOR_CONFIG_MAX_FILE_BYTES / 1024)} KiB read limit and was skipped.`);
      return null;
    }
    return await readFile(filePath, "utf8");
  } catch {
    pushDiagnostic(diagnostics, `${displayPath} could not be read.`);
    return null;
  }
}

function parseMcpServerRecord(
  name: string,
  raw: unknown,
  scope: "user" | "project",
  sourcePath: string,
): CursorMcpServerSummary {
  const safeName = name.trim().slice(0, 256) || "unnamed";
  const record = asRecord(raw);
  if (!record) {
    return {
      name: safeName,
      scope,
      sourcePath,
      transport: "unknown",
      envKeys: [],
      headerKeys: [],
      hasRedactedSecrets: false,
      status: "invalid",
      note: "Server entry is not a JSON object.",
    };
  }

  const disabled = record.disabled === true || record.enabled === false;
  const rawType = trimmedString(record.type)?.toLowerCase();
  const envObj = asRecord(record.env);
  const envKeys = envObj ? Object.keys(envObj).map((k) => k.slice(0, 128)).toSorted().slice(0, 128) : [];
  const hasEnvValues = envObj
    ? Object.values(envObj).some((v) => typeof v === "string" ? v.trim().length > 0 : v !== undefined && v !== null)
    : false;

  const headersObj = asRecord(record.headers);
  const headerKeys = headersObj ? Object.keys(headersObj).map((k) => k.slice(0, 128)).toSorted().slice(0, 128) : [];
  const hasHeaderValues = headersObj
    ? Object.values(headersObj).some((v) => typeof v === "string" ? v.trim().length > 0 : v !== undefined && v !== null)
    : false;

  const rawUrl = trimmedString(record.url);
  if (rawUrl) {
    const sanitized = sanitizeCursorMcpUrl(rawUrl);
    if (!sanitized.url) {
      return {
        name: safeName,
        scope,
        sourcePath,
        transport: rawType === "sse" ? "sse" : "http",
        envKeys,
        headerKeys,
        hasRedactedSecrets: sanitized.hadSecrets || hasEnvValues || hasHeaderValues,
        status: "invalid",
        note: "Server URL is not a valid http(s) URL.",
      };
    }
    return {
      name: safeName,
      scope,
      sourcePath,
      transport: rawType === "sse" ? "sse" : "http",
      url: sanitized.url,
      envKeys,
      headerKeys,
      hasRedactedSecrets: sanitized.hadSecrets || hasEnvValues || hasHeaderValues,
      status: disabled ? "disabled" : "configured",
      ...(disabled ? { note: "Disabled in Cursor configuration." } : {}),
    };
  }

  const rawCommand = trimmedString(record.command);
  if (rawCommand) {
    const rawArgs = Array.isArray(record.args)
      ? record.args.filter((arg): arg is string => typeof arg === "string")
      : [];
    const argHasSecret = rawArgs.some((arg) => SENSITIVE_ARG_PATTERN.test(arg));
    const commandLabel = basename(rawCommand).slice(0, 512) || rawCommand.slice(0, 512);
    return {
      name: safeName,
      scope,
      sourcePath,
      transport: "stdio",
      command: commandLabel,
      envKeys,
      headerKeys,
      hasRedactedSecrets: argHasSecret || hasEnvValues || hasHeaderValues,
      status: disabled ? "disabled" : "configured",
      ...(disabled ? { note: "Disabled in Cursor configuration." } : {}),
    };
  }

  return {
    name: safeName,
    scope,
    sourcePath,
    transport: "unknown",
    envKeys,
    headerKeys,
    hasRedactedSecrets: hasEnvValues || hasHeaderValues,
    status: "invalid",
    note: "Missing command or URL.",
  };
}

async function discoverMcpFile(
  filePath: string,
  containRoot: string | undefined,
  scope: "user" | "project",
  displayPath: string,
  mcpServers: CursorMcpServerSummary[],
  diagnostics: string[],
): Promise<void> {
  const text = await readBoundedTextFile(filePath, containRoot, displayPath, diagnostics);
  if (text === null) return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    pushDiagnostic(diagnostics, `${displayPath} is not valid JSON.`);
    return;
  }
  const root = asRecord(parsed);
  const servers = asRecord(root?.mcpServers);
  if (!servers) {
    if (root && "mcpServers" in root) {
      pushDiagnostic(diagnostics, `${displayPath}: mcpServers must be an object.`);
    }
    return;
  }
  for (const [name, entry] of Object.entries(servers)) {
    if (mcpServers.length >= CURSOR_CONFIG_MAX_MCP_SERVERS) {
      pushDiagnostic(diagnostics, `Reached the ${CURSOR_CONFIG_MAX_MCP_SERVERS} MCP server inspection limit.`);
      break;
    }
    mcpServers.push(parseMcpServerRecord(name, entry, scope, displayPath));
  }
}

async function inspectPluginDirectory(
  pluginDir: string,
  containRoot: string | undefined,
  scope: "user" | "project",
  displayDir: string,
  mcpServers: CursorMcpServerSummary[],
  diagnostics: string[],
): Promise<CursorPluginSummary | null> {
  if (containRoot && !(await realPathStaysInside(containRoot, pluginDir))) {
    pushDiagnostic(diagnostics, `${displayDir} links outside the project and was skipped.`);
    return null;
  }
  const folderName = basename(pluginDir).slice(0, 256);
  const manifestCandidates = [
    { path: join(pluginDir, ".cursor-plugin", "plugin.json"), display: `${displayDir}/.cursor-plugin/plugin.json` },
    { path: join(pluginDir, "plugin.json"), display: `${displayDir}/plugin.json` },
  ];
  let manifestText: string | null = null;
  let manifestDisplay = displayDir;
  for (const candidate of manifestCandidates) {
    const text = await readBoundedTextFile(candidate.path, containRoot, candidate.display, diagnostics);
    if (text !== null) {
      manifestText = text;
      manifestDisplay = candidate.display;
      break;
    }
  }
  const pluginMcpPath = join(pluginDir, "mcp.json");
  const pluginMcpDisplay = `${displayDir}/mcp.json`;
  const pluginMcpNames: string[] = [];

  const beforeCount = mcpServers.length;
  await discoverMcpFile(pluginMcpPath, containRoot, scope, pluginMcpDisplay, mcpServers, diagnostics);
  for (let i = beforeCount; i < mcpServers.length; i += 1) {
    pluginMcpNames.push(mcpServers[i]!.name);
  }

  if (manifestText === null) {
    if (pluginMcpNames.length === 0) return null;
    return {
      id: folderName,
      name: folderName,
      scope,
      sourcePath: pluginMcpDisplay,
      status: "configured",
      mcpServerNames: pluginMcpNames,
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(manifestText);
  } catch {
    return {
      id: folderName,
      name: folderName,
      scope,
      sourcePath: manifestDisplay,
      status: "invalid",
      mcpServerNames: pluginMcpNames,
      note: "Plugin manifest is not valid JSON.",
    };
  }

  const record = asRecord(parsed);
  if (!record) {
    return {
      id: folderName,
      name: folderName,
      scope,
      sourcePath: manifestDisplay,
      status: "invalid",
      mcpServerNames: pluginMcpNames,
      note: "Plugin manifest must be a JSON object.",
    };
  }

  const inlineMcp = asRecord(record.mcpServers);
  if (inlineMcp) {
    for (const [serverName, entry] of Object.entries(inlineMcp)) {
      if (mcpServers.length < CURSOR_CONFIG_MAX_MCP_SERVERS) {
        mcpServers.push(parseMcpServerRecord(serverName, entry, scope, manifestDisplay));
      }
      if (!pluginMcpNames.includes(serverName) && pluginMcpNames.length < 128) {
        pluginMcpNames.push(serverName.slice(0, 256));
      }
    }
  }

  const id = (trimmedString(record.id) ?? trimmedString(record.name) ?? folderName).slice(0, 256);
  const name = (trimmedString(record.name) ?? id).slice(0, 256);
  const version = trimmedString(record.version)?.slice(0, 100);
  const description = trimmedString(record.description)?.slice(0, 500);

  return {
    id,
    name,
    ...(version ? { version } : {}),
    ...(description ? { description } : {}),
    scope,
    sourcePath: manifestDisplay,
    status: "configured",
    mcpServerNames: pluginMcpNames,
  };
}

async function discoverPluginsRoot(
  rootDir: string,
  containRoot: string | undefined,
  scope: "user" | "project",
  displayRoot: string,
  plugins: CursorPluginSummary[],
  mcpServers: CursorMcpServerSummary[],
  diagnostics: string[],
): Promise<void> {
  try {
    const linkInfo = await lstat(rootDir);
    if (!linkInfo.isDirectory() && !linkInfo.isSymbolicLink()) return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    pushDiagnostic(diagnostics, `${displayRoot} could not be accessed.`);
    return;
  }
  if (containRoot && !(await realPathStaysInside(containRoot, rootDir))) {
    pushDiagnostic(diagnostics, `${displayRoot} links outside the project and was skipped.`);
    return;
  }
  let entries;
  try {
    entries = await readdir(rootDir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    pushDiagnostic(diagnostics, `${displayRoot} could not be listed.`);
    return;
  }
  for (const entry of entries.toSorted((a, b) => a.name.localeCompare(b.name))) {
    if (plugins.length >= CURSOR_CONFIG_MAX_PLUGINS) {
      pushDiagnostic(diagnostics, `Reached the ${CURSOR_CONFIG_MAX_PLUGINS} plugin inspection limit.`);
      break;
    }
    if (entry.name.startsWith(".")) continue;
    const candidatePath = join(rootDir, entry.name);
    let isDir = entry.isDirectory();
    if (!isDir && entry.isSymbolicLink()) {
      try {
        isDir = (await stat(candidatePath)).isDirectory();
      } catch {
        isDir = false;
      }
    }
    if (!isDir) continue;
    const summary = await inspectPluginDirectory(
      candidatePath,
      containRoot,
      scope,
      `${displayRoot}/${entry.name}`,
      mcpServers,
      diagnostics,
    );
    if (summary) plugins.push(summary);
  }
}

/**
 * Inspects Cursor's on-disk MCP and plugin configurations read-only for the user's home and an
 * optional workspace folder. Never reads Cursor auth/token files and never exposes secret values.
 */
export async function discoverCursorDiskConfig(
  input: DiscoverCursorDiskConfigInput = {},
): Promise<CursorDiskConfigSummary> {
  const home = resolve(input.homeDirectory?.trim() || input.env?.HOME?.trim() || homedir());
  const workspace = input.workspacePath?.trim() ? resolve(input.workspacePath.trim()) : undefined;
  const realHome = await realpathOrUndefined(home);
  const realWorkspace = workspace ? await realpathOrUndefined(workspace) : undefined;

  const mcpServers: CursorMcpServerSummary[] = [];
  const plugins: CursorPluginSummary[] = [];
  const diagnostics: string[] = [];

  await discoverMcpFile(
    join(home, ".cursor", "mcp.json"),
    realHome,
    "user",
    "~/.cursor/mcp.json",
    mcpServers,
    diagnostics,
  );
  await discoverPluginsRoot(
    join(home, ".cursor", "plugins"),
    realHome,
    "user",
    "~/.cursor/plugins",
    plugins,
    mcpServers,
    diagnostics,
  );

  if (workspace && realWorkspace) {
    await discoverMcpFile(
      join(workspace, ".cursor", "mcp.json"),
      realWorkspace,
      "project",
      ".cursor/mcp.json",
      mcpServers,
      diagnostics,
    );
    await discoverPluginsRoot(
      join(workspace, ".cursor", "plugins"),
      realWorkspace,
      "project",
      ".cursor/plugins",
      plugins,
      mcpServers,
      diagnostics,
    );
  }

  return {
    mcpServers,
    plugins,
    diagnostics,
    inspectedAt: new Date().toISOString(),
  };
}
