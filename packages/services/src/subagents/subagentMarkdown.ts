/* eslint-disable max-lines -- The profile reader and writer keep every field, its validation and its formatting together so a saved profile reloads identically. */
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { appendGenerationDefaultLines, parseGenerationDefaults } from "./subagentMarkdownGeneration.js";
import {
  createAgentStateId, formatAgentAutoCompactThreshold, agentAutoCompactField, parseSubagentMarkdownSelection, formatSubagentMarkdownModel,
  type AgentColor,
  type AgentDiagnostic,
  type AgentMemoryScope,
  type AgentPermissionDefault,
  type AgentPermissionMode,
  type AgentPromptProfile,
  type AgentScope,
  type AgentSummary,
  type SubAgentConfig,
} from "@orvlet/shared";

const VALID_COLORS = new Set<AgentColor>([
  "red",
  "blue",
  "green",
  "yellow",
  "purple",
  "orange",
  "pink",
  "cyan",
]);

const VALID_PERMISSION_MODES = new Set<AgentPermissionMode>(["auto", "plan"]);
const VALID_PROMPT_PROFILES = new Set<AgentPromptProfile>(["full", "compact", "minimal"]);
const VALID_PERMISSION_DEFAULTS = new Set<AgentPermissionDefault>(["ask", "edit", "full"]);
const VALID_MEMORY_SCOPES = new Set<AgentMemoryScope>(["user", "project", "local"]);

interface ParseSubagentMarkdownInput {
  content: string;
  path: string;
  scope: AgentScope;
}

interface ParseSubagentMarkdownResult {
  agent?: AgentSummary;
  diagnostic?: AgentDiagnostic;
}

export function parseSubagentMarkdown(
  input: ParseSubagentMarkdownInput,
): ParseSubagentMarkdownResult {
  const parsed = splitMarkdownFrontmatter(input.content);
  if (!parsed.frontmatter) {
    return {
      diagnostic: {
        code: "agent_missing_frontmatter",
        message: `Agent Markdown must include frontmatter: ${input.path}`,
        path: input.path,
      },
    };
  }

  // runtime Use of loose frontmatter the word; Settings Read in the same language,
  // avoid CLI has been charged profile Because not strict YAML and in GUI The disappears.
  const frontmatter = parseRuntimeCompatibleFrontmatter(parsed.frontmatter);

  const name = scalarString(frontmatter.name);
  const description = scalarString(frontmatter.description)?.replace(/\\n/gu, "\n");
  if (!name) {
    return missingRequiredDiagnostic("name", input.path);
  }
  if (!description) {
    return missingRequiredDiagnostic("description", input.path);
  }

  const source = input.scope === "built-in" ? "built-in" : "user";
  const modelSelection = parseSubagentMarkdownSelection(frontmatter);
  const color = normalizeEnum(frontmatter.color, VALID_COLORS);
  const avatarText = scalarString(frontmatter.avatar)?.trim();
  const avatar = avatarText && [...avatarText].length <= 8 ? avatarText : undefined;
  const permissionMode = normalizeEnum(frontmatter.permissionMode, VALID_PERMISSION_MODES);
  const promptProfile = normalizeEnum(lowercase(frontmatter.promptProfile), VALID_PROMPT_PROFILES);
  const defaultPermissionMode = normalizeEnum(lowercase(frontmatter.defaultPermissionMode), VALID_PERMISSION_DEFAULTS);
  const maxTurns = normalizePositiveInteger(frontmatter.maxTurns);
  const generationDefaults = parseGenerationDefaults(frontmatter);
  const tools = parseToolSpecList(frontmatter.tools);
  const disallowedTools = parseToolSpecList(frontmatter.disallowedTools);
  const skills = parseStringList(frontmatter.skills);
  const background = parseOptionalBoolean(frontmatter.background);
  const memory = normalizeEnum(lowercase(frontmatter.memory), VALID_MEMORY_SCOPES);
  const injectAgentsMd = parseOptionalBoolean(frontmatter.injectAgentsMd);
  const mcpServers = Array.isArray(frontmatter.mcpServers) ? frontmatter.mcpServers : undefined;

  return {
    agent: {
      id: createAgentStateId({ name, scope: input.scope, source }),
      name,
      description,
      systemPrompt: parsed.body.trim(),
      ...(color ? { color } : {}),
      ...(avatar ? { avatar } : {}),
      ...(modelSelection ? { modelSelection } : {}),
      ...(tools ? { tools } : {}),
      ...(disallowedTools ? { disallowedTools } : {}),
      ...(skills ? { skills } : {}),
      ...(permissionMode ? { permissionMode } : {}),
      ...(promptProfile ? { promptProfile } : {}),
      ...(defaultPermissionMode ? { defaultPermissionMode } : {}),
      ...(maxTurns ? { maxTurns } : {}),
      ...(generationDefaults ? { generationDefaults } : {}),
      ...agentAutoCompactField(frontmatter.autoCompact),
      ...(background !== undefined ? { background } : {}),
      ...(memory ? { memory } : {}),
      ...(injectAgentsMd !== undefined ? { injectAgentsMd } : {}),
      ...(mcpServers ? { mcpServers } : {}),
      path: input.path,
      scope: input.scope,
      source,
      enabled: true,
      // Built-in agents are read-only; plugin agents are set read-only by discoverPluginAgents.
      readOnly: input.scope === "built-in",
    },
  };
}

export function serializeSubagentMarkdown(config: SubAgentConfig): string {
  const frontmatterLines: string[] = [
    `name: "${escapeYamlString(config.name)}"`,
    `description: "${escapeYamlString(config.description)}"`,
  ];
  appendScalar(frontmatterLines, "color", config.color);
  appendScalar(frontmatterLines, "avatar", config.avatar);
  if (config.modelSelection) {
    appendScalar(frontmatterLines, "model", formatSubagentMarkdownModel(config.modelSelection));
    appendScalar(frontmatterLines, "thoughtLevel", config.modelSelection.options?.reasoningLevel);
  }
  appendList(frontmatterLines, "tools", config.tools);
  appendList(frontmatterLines, "disallowedTools", config.disallowedTools);
  appendList(frontmatterLines, "skills", config.skills);
  appendScalar(frontmatterLines, "permissionMode", config.permissionMode);
  appendScalar(frontmatterLines, "promptProfile", config.promptProfile);
  appendScalar(frontmatterLines, "defaultPermissionMode", config.defaultPermissionMode);
  if (config.maxTurns !== undefined) frontmatterLines.push(`maxTurns: ${config.maxTurns}`);
  appendGenerationDefaultLines(frontmatterLines, config.generationDefaults);
  if (config.autoCompact) frontmatterLines.push(`autoCompact: "${formatAgentAutoCompactThreshold(config.autoCompact)}"`);
  if (config.background !== undefined) {
    frontmatterLines.push(`background: ${config.background ? "true" : "false"}`);
  }
  appendScalar(frontmatterLines, "memory", config.memory);
  if (config.injectAgentsMd !== undefined) {
    frontmatterLines.push(`injectAgentsMd: ${config.injectAgentsMd ? "true" : "false"}`);
  }
  appendUnknownList(frontmatterLines, "mcpServers", config.mcpServers);

  return `---\n${frontmatterLines.join("\n")}\n---\n${formatBody(config.systemPrompt)}`;
}

function lowercase(value: unknown): unknown {
  return typeof value === "string" ? value.trim().toLowerCase() : value;
}

function splitMarkdownFrontmatter(content: string): { body: string; frontmatter?: string } {
  const normalized = content.replace(/^\uFEFF/u, "").replace(/\r\n/g, "\n");
  if (!normalized.startsWith("---")) {
    return { body: normalized };
  }

  const lines = normalized.split("\n");
  if (lines[0]?.trim() !== "---") {
    return { body: normalized };
  }
  const endIndex = lines.findIndex((line, index) => index > 0 && line.trim() === "---");
  if (endIndex < 0) {
    return { body: normalized };
  }

  return {
    frontmatter: lines.slice(1, endIndex).join("\n"),
    body: lines.slice(endIndex + 1).join("\n"),
  };
}

function parseRuntimeCompatibleFrontmatter(frontmatter: string): Record<string, unknown> {
  const looseValues = parseLooseFrontmatter(frontmatter);
  let yamlValues: Record<string, unknown> = {};
  try {
    const rawFrontmatter = parseYaml(frontmatter) as unknown;
    yamlValues = isObjectRecord(rawFrontmatter) ? rawFrontmatter : {};
  } catch {
    yamlValues = {};
  }

  return {
    ...yamlValues,
    ...looseValues,
    ...(Array.isArray(yamlValues.mcpServers) ? { mcpServers: yamlValues.mcpServers } : {}),
  };
}

function parseLooseFrontmatter(frontmatter: string): Record<string, unknown> {
  const values: Record<string, unknown> = {};
  const lines = frontmatter.split(/\r?\n/u);
  let pendingListKey: string | undefined;

  for (const rawLine of lines) {
    const line = rawLine.trimEnd();
    if (!line.trim() || line.trimStart().startsWith("#")) continue;

    const listMatch = line.match(/^\s*-\s+(.*)$/u);
    if (listMatch && pendingListKey) {
      const existing = Array.isArray(values[pendingListKey])
        ? (values[pendingListKey] as unknown[])
        : [];
      values[pendingListKey] = [...existing, parseScalarValue(listMatch[1] ?? "")];
      continue;
    }

    pendingListKey = undefined;
    const keyValue = line.match(/^([A-Za-z][A-Za-z0-9_-]*)\s*:\s*(.*)$/u);
    if (!keyValue) continue;
    const key = keyValue[1]!;
    const rawValue = keyValue[2] ?? "";
    if (rawValue.trim() === "") {
      values[key] = [];
      pendingListKey = key;
      continue;
    }
    values[key] = parseScalarValue(rawValue);
  }

  return values;
}

function parseScalarValue(rawValue: string): unknown {
  const value = stripInlineComment(rawValue.trim());
  if (value === "true") return true;
  if (value === "false") return false;
  if (/^\d+$/u.test(value)) return Number(value);
  if (value.startsWith("[") && value.endsWith("]")) {
    return splitTopLevelList(value.slice(1, -1)).map((item) =>
      unquoteScalar(stripInlineComment(item.trim())),
    );
  }
  if (value.startsWith("{") && value.endsWith("}")) {
    try {
      return JSON.parse(value) as unknown;
    } catch {
      // Runtime-compatible loose frontmatter against illegal inline mapping retain the original string;
      // DOWN strictly ModelSelection schema You will reject it, not let it all agent The documents disappear.
      return value;
    }
  }
  return unquoteScalar(value);
}

function stripInlineComment(value: string): string {
  let quote: string | undefined;
  for (let index = 0; index < value.length; index += 1) {
    const char = value[index];
    if ((char === '"' || char === "'") && value[index - 1] !== "\\") {
      quote = quote === char ? undefined : (quote ?? char);
    }
    if (!quote && char === "#" && /\s/u.test(value[index - 1] ?? "")) {
      return value.slice(0, index).trimEnd();
    }
  }
  return value;
}

function splitTopLevelList(value: string): string[] {
  const items: string[] = [];
  let current = "";
  let quote: string | undefined;
  let parenDepth = 0;
  for (const char of value) {
    if ((char === '"' || char === "'") && !quote) {
      quote = char;
      current += char;
      continue;
    }
    if (quote === char) {
      quote = undefined;
      current += char;
      continue;
    }
    if (!quote && char === "(") parenDepth += 1;
    if (!quote && char === ")") parenDepth = Math.max(0, parenDepth - 1);
    if (!quote && parenDepth === 0 && char === ",") {
      if (current.trim()) items.push(current.trim());
      current = "";
      continue;
    }
    current += char;
  }
  if (current.trim()) items.push(current.trim());
  return items;
}

function unquoteScalar(value: string): string {
  if (
    (value.startsWith('"') && value.endsWith('"')) ||
    (value.startsWith("'") && value.endsWith("'"))
  ) {
    try {
      const parsed: unknown = parseYaml(value);
      if (typeof parsed === "string") return parsed;
    } catch {
      // Preserve the legacy loose-scalar fallback when strict YAML cannot parse it.
    }
    return value.slice(1, -1);
  }
  return value;
}

function missingRequiredDiagnostic(field: string, path: string): { diagnostic: AgentDiagnostic } {
  return {
    diagnostic: {
      code: "agent_missing_required_frontmatter",
      message: `Agent frontmatter must include ${field}: ${path}`,
      path,
    },
  };
}

function scalarString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function normalizeEnum<T extends string>(value: unknown, valid: Set<T>): T | undefined {
  const raw = scalarString(value);
  return raw && valid.has(raw as T) ? (raw as T) : undefined;
}

function parseOptionalBoolean(value: unknown): boolean | undefined {
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    if (value.toLowerCase() === "true") return true;
    if (value.toLowerCase() === "false") return false;
  }
  return undefined;
}

function normalizePositiveInteger(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isInteger(value) && value > 0) return value;
  if (typeof value === "string" && /^\d+$/u.test(value)) {
    const parsed = Number(value);
    return parsed > 0 ? parsed : undefined;
  }
  return undefined;
}

function parseStringList(value: unknown): string[] | undefined {
  if (Array.isArray(value)) {
    return nonEmptyList(
      value.filter((item): item is string => typeof item === "string").map((item) => item.trim()),
    );
  }
  if (typeof value !== "string") return undefined;
  return nonEmptyList(
    value
      .split(/[,\s]+/u)
      .map((item) => item.trim())
      .filter(Boolean),
  );
}

function parseToolSpecList(value: unknown): string[] | undefined {
  if (Array.isArray(value)) {
    return nonEmptyList(
      value.filter((item): item is string => typeof item === "string").map((item) => item.trim()),
    );
  }
  if (typeof value !== "string") return undefined;

  const result: string[] = [];
  let current = "";
  let parenDepth = 0;
  for (const char of value) {
    if (char === "(") parenDepth += 1;
    if (char === ")") parenDepth = Math.max(0, parenDepth - 1);
    if (parenDepth === 0 && (char === "," || /\s/u.test(char))) {
      if (current.trim()) result.push(current.trim());
      current = "";
      continue;
    }
    current += char;
  }
  if (current.trim()) result.push(current.trim());
  return nonEmptyList(result);
}

function nonEmptyList(values: string[]): string[] | undefined {
  const filtered = values.filter((item) => item.length > 0);
  return filtered.length > 0 ? filtered : undefined;
}

function appendScalar(lines: string[], key: string, value: string | undefined): void {
  if (value === undefined || value.length === 0) return;
  lines.push(`${key}: ${formatYamlScalar(value)}`);
}

function appendList(lines: string[], key: string, values: readonly string[] | undefined): void {
  if (!values || values.length === 0) return;
  lines.push(`${key}:`);
  for (const value of values) {
    lines.push(`  - ${formatYamlScalar(value)}`);
  }
}

function appendUnknownList(
  lines: string[],
  key: string,
  values: readonly unknown[] | undefined,
): void {
  if (!values || values.length === 0) return;
  if (isStringArray(values)) {
    appendList(lines, key, values);
    return;
  }
  // GUI At present no mcpServers Structured forms, but saved will rewrite the whole
  // frontmatter; The number of objects must be YAML Structure rewrite, avoiding emptiness when editing other fields MCP The configuration.
  const serialized = stringifyYaml({ [key]: values }, { lineWidth: 0 }).trimEnd();
  lines.push(...serialized.split("\n"));
}

function isStringArray(values: readonly unknown[]): values is readonly string[] {
  return values.every((value) => typeof value === "string");
}

function formatYamlScalar(value: string): string {
  // `*` and contains `: ` The tools pattern in YAML plain scalar It will be considered as
  // alias/map, must quote Then write again, guaranteed to be saved Markdown can be parser to read again.
  if (isSafePlainYamlScalar(value)) {
    return value;
  }
  return `"${escapeYamlString(value)}"`;
}

function isSafePlainYamlScalar(value: string): boolean {
  if (value.length === 0 || value.trim() !== value) return false;
  if (/^(?:false|null|true|~)$/iu.test(value)) return false;
  if (/^[-+]?(?:\d+|\d*\.\d+)(?:e[-+]?\d+)?$/iu.test(value)) return false;
  if (/^[*?:,[\]{}&!|>'"%@`-]/u.test(value)) return false;
  if (value.includes("#") || /:\s/u.test(value)) return false;
  return /^[A-Za-z0-9_./@*][A-Za-z0-9_./@*\s()-]*$/u.test(value);
}

function escapeYamlString(value: string): string {
  return value
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\n/g, "\\n")
    .replace(/\r/g, "\\r");
}

function formatBody(systemPrompt: string): string {
  const body = systemPrompt.trim();
  return body.length > 0 ? `\n${body}\n` : "\n";
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

