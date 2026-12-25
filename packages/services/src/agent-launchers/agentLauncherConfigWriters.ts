// Writers for other agents' configuration files (specs/agent-launchers.md, "Set up and Restore").
// Each writer is pure (text in, text out) and changes only Orvlet's own `orvlet-local` entry.
import { parse as parseToml } from "smol-toml";
import { isMap, parseDocument } from "yaml";
import {
  AGENT_LAUNCHER_PROVIDER_ID,
  gooseProviderEntry,
  hermesProviderEntry,
  type AgentLauncherModelLimits,
  openCodeProviderEntry,
  piProviderEntry,
  type AgentLauncherSetupFormat,
  type NormalizedAgentLauncherEndpoint,
} from "@orvlet/shared/agent-launchers";

export const CODEX_BLOCK_BEGIN = "# >>> orvlet agent launcher >>>";
export const CODEX_BLOCK_END = "# <<< orvlet agent launcher <<<";

function tomlString(value: string): string {
  return JSON.stringify(value);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Removes Orvlet's marked block (and the blank line before it) from a Codex config. */
export function removeCodexBlock(text: string): string {
  const begin = text.indexOf(CODEX_BLOCK_BEGIN);
  if (begin < 0) return text;
  const endMarker = text.indexOf(CODEX_BLOCK_END, begin);
  if (endMarker < 0) throw new Error("The Orvlet block in the Codex configuration has no end marker; edit it by hand first.");
  let end = endMarker + CODEX_BLOCK_END.length;
  if (text[end] === "\n") end += 1;
  let start = begin;
  if (start > 0 && text.slice(0, start).endsWith("\n\n")) start -= 1;
  return text.slice(0, start) + text.slice(end);
}

export function renderCodexConfig(
  existing: string | null,
  endpoint: NormalizedAgentLauncherEndpoint,
  model: string,
  fileLabel: string,
  apiKey?: string,
): string {
  const rest = removeCodexBlock(existing ?? "");
  let parsedRest: Record<string, unknown>;
  try {
    parsedRest = parseToml(rest) as Record<string, unknown>;
  } catch (error) {
    throw new Error(`${fileLabel} is not valid TOML; fix it first (${error instanceof Error ? error.message : String(error)}).`);
  }
  const providers = parsedRest.model_providers;
  const profiles = parsedRest.profiles;
  if (
    (isPlainObject(providers) && AGENT_LAUNCHER_PROVIDER_ID in providers) ||
    (isPlainObject(profiles) && AGENT_LAUNCHER_PROVIDER_ID in profiles)
  ) {
    throw new Error(`${fileLabel} already defines ${AGENT_LAUNCHER_PROVIDER_ID}; remove it first.`);
  }
  const block = [
    CODEX_BLOCK_BEGIN,
    `[model_providers.${AGENT_LAUNCHER_PROVIDER_ID}]`,
    `name = ${tomlString("Local model (Orvlet)")}`,
    `base_url = ${tomlString(endpoint.base)}`,
    `wire_api = "responses"`,
    ...(apiKey ? [`experimental_bearer_token = ${tomlString(apiKey)}`] : []),
    "",
    `[profiles.${AGENT_LAUNCHER_PROVIDER_ID}]`,
    `model_provider = ${tomlString(AGENT_LAUNCHER_PROVIDER_ID)}`,
    `model = ${tomlString(model)}`,
    CODEX_BLOCK_END,
    "",
  ].join("\n");
  const prefix = rest.length === 0 ? "" : rest.endsWith("\n") ? `${rest}\n` : `${rest}\n\n`;
  const next = `${prefix}${block}`;
  try {
    parseToml(next);
  } catch (error) {
    throw new Error(`The new ${fileLabel} would not be valid TOML (${error instanceof Error ? error.message : String(error)}).`);
  }
  return next;
}

/**
 * Numbers that JSON.parse/stringify would not write back unchanged (`1.0`, `1e3`, integers beyond
 * 2^53). A file with one is refused rather than silently rewritten.
 */
export function findLossyJsonNumber(text: string): string | null {
  let index = 0;
  while (index < text.length) {
    const char = text[index]!;
    if (char === '"') {
      index += 1;
      while (index < text.length && text[index] !== '"') index += text[index] === "\\" ? 2 : 1;
      index += 1;
      continue;
    }
    if (char === "-" || (char >= "0" && char <= "9")) {
      const match = /^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(text.slice(index));
      if (match) {
        const token = match[0];
        if (JSON.stringify(JSON.parse(token)) !== token) return token;
        index += token.length;
        continue;
      }
    }
    index += 1;
  }
  return null;
}

function parsePlainJsonObject(existing: string | null, fileLabel: string): Record<string, unknown> {
  if (existing === null || existing.trim() === "") return {};
  const lossy = findLossyJsonNumber(existing);
  if (lossy !== null) {
    throw new Error(`${fileLabel} contains the number ${lossy}, which would not be written back exactly; add the entry by hand.`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(existing);
  } catch {
    throw new Error(`${fileLabel} is not plain JSON; edit it by hand or remove it first.`);
  }
  if (!isPlainObject(parsed)) throw new Error(`${fileLabel} is not plain JSON; edit it by hand or remove it first.`);
  return parsed;
}

export function renderOpenCodeConfig(
  existing: string | null,
  endpoint: NormalizedAgentLauncherEndpoint,
  model: string,
  fileLabel: string,
  apiKey?: string,
  limits?: AgentLauncherModelLimits,
): string {
  const config = parsePlainJsonObject(existing, fileLabel);
  if (existing === null && !("$schema" in config)) config.$schema = "https://opencode.ai/config.json";
  const provider = isPlainObject(config.provider) ? { ...config.provider } : {};
  if (config.provider !== undefined && !isPlainObject(config.provider)) {
    throw new Error(`${fileLabel} has a "provider" value that is not an object; edit it by hand first.`);
  }
  provider[AGENT_LAUNCHER_PROVIDER_ID] = openCodeProviderEntry(endpoint, model, apiKey, limits);
  config.provider = provider;
  return `${JSON.stringify(config, null, 2)}\n`;
}

export function renderPiModels(
  existing: string | null,
  endpoint: NormalizedAgentLauncherEndpoint,
  model: string,
  fileLabel: string,
  apiKey?: string,
  limits?: AgentLauncherModelLimits,
): string {
  const config = parsePlainJsonObject(existing, fileLabel);
  if (config.providers !== undefined && !isPlainObject(config.providers)) {
    throw new Error(`${fileLabel} has a "providers" value that is not an object; edit it by hand first.`);
  }
  const providers = isPlainObject(config.providers) ? { ...config.providers } : {};
  providers[AGENT_LAUNCHER_PROVIDER_ID] = piProviderEntry(endpoint, model, apiKey, limits);
  config.providers = providers;
  return `${JSON.stringify(config, null, 2)}\n`;
}

export function renderGooseProvider(
  existing: string | null,
  endpoint: NormalizedAgentLauncherEndpoint,
  model: string,
  fileLabel: string,
  apiKey?: string,
  limits?: AgentLauncherModelLimits,
): string {
  const config = parsePlainJsonObject(existing, fileLabel);
  // The file is dedicated to one provider and its name is ours; never take over somebody else's.
  if (config.name !== undefined && config.name !== AGENT_LAUNCHER_PROVIDER_ID) {
    throw new Error(`${fileLabel} describes a different Goose provider; remove it first.`);
  }
  return `${JSON.stringify({ ...config, ...gooseProviderEntry(endpoint, model, apiKey, limits) }, null, 2)}\n`;
}

export function renderHermesConfig(
  existing: string | null,
  endpoint: NormalizedAgentLauncherEndpoint,
  fileLabel: string,
  apiKey?: string,
): string {
  const document = parseDocument(existing ?? "");
  if (document.errors.length > 0) {
    throw new Error(`${fileLabel} is not valid YAML; fix it first (${document.errors[0]?.message ?? "parse error"}).`);
  }
  if (document.contents !== null && !isMap(document.contents)) {
    throw new Error(`${fileLabel} is not a YAML map; edit it by hand first.`);
  }
  const providers = document.get("providers");
  if (providers !== undefined && providers !== null && !isMap(providers)) {
    throw new Error(`${fileLabel} has a "providers" value that is not a map; edit it by hand first.`);
  }
  // Textual first, so comments, flow collections and scalars elsewhere stay byte for byte; the
  // document model (which keeps comments but may reformat) is the fallback, and the preview's diff
  // shows exactly what changes either way.
  if (apiKey !== undefined) {
    document.setIn(["providers", AGENT_LAUNCHER_PROVIDER_ID], document.createNode(hermesProviderEntry(endpoint, apiKey)));
    return document.toString();
  }
  const textual = insertHermesProviderText(existing ?? "", endpoint.base);
  if (textual !== null && hermesBaseUrl(textual) === endpoint.base) return textual;
  document.setIn(["providers", AGENT_LAUNCHER_PROVIDER_ID], document.createNode(hermesProviderEntry(endpoint)));
  return document.toString();
}

function hermesBaseUrl(text: string): unknown {
  const parsed = parseDocument(text);
  if (parsed.errors.length > 0) return undefined;
  return parsed.getIn(["providers", AGENT_LAUNCHER_PROVIDER_ID, "base_url"]);
}

/** Adds or updates `providers.orvlet-local.base_url` in block-style YAML text, or null. */
export function insertHermesProviderText(text: string, baseUrl: string): string | null {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.length > 0 ? text.split(/\r?\n/) : [];
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  const value = JSON.stringify(baseUrl);
  const providersIndex = lines.findIndex((line) => /^providers:\s*(#.*)?$/.test(line));
  if (providersIndex < 0) {
    if (lines.some((line) => /^providers\s*:/.test(line))) return null; // flow or scalar value
    return [...lines, "providers:", `  ${AGENT_LAUNCHER_PROVIDER_ID}:`, `    base_url: ${value}`, ""].join(eol);
  }
  let end = providersIndex + 1;
  while (end < lines.length && (lines[end]!.trim() === "" || /^\s/.test(lines[end]!))) end += 1;
  const child = lines.slice(providersIndex + 1, end).find((line) => line.trim() && !line.trim().startsWith("#"));
  const indent = child ? (/^(\s+)/.exec(child)?.[1] ?? "  ") : "  ";
  const entryIndex = lines.findIndex((line, index) => index > providersIndex && index < end && line === `${indent}${AGENT_LAUNCHER_PROVIDER_ID}:`);
  if (entryIndex < 0) {
    lines.splice(providersIndex + 1, 0, `${indent}${AGENT_LAUNCHER_PROVIDER_ID}:`, `${indent}${indent}base_url: ${value}`);
    return [...lines, ""].join(eol);
  }
  const baseIndex = lines.findIndex((line, index) => index > entryIndex && index < end && /^\s+base_url:/.test(line));
  if (baseIndex !== entryIndex + 1) return null;
  lines[baseIndex] = `${/^(\s+)/.exec(lines[baseIndex]!)?.[1] ?? `${indent}${indent}`}base_url: ${value}`;
  return [...lines, ""].join(eol);
}

export function renderAgentLauncherSetup(params: {
  format: AgentLauncherSetupFormat;
  existing: string | null;
  endpoint: NormalizedAgentLauncherEndpoint;
  model: string;
  fileLabel: string;
  apiKey?: string;
  /** Context and generation limits to write for the model (Flint follows the engine context, row 2194). */
  limits?: AgentLauncherModelLimits;
}): string {
  switch (params.format) {
    case "codex-toml":
      return renderCodexConfig(params.existing, params.endpoint, params.model, params.fileLabel, params.apiKey);
    case "opencode-json":
      return renderOpenCodeConfig(params.existing, params.endpoint, params.model, params.fileLabel, params.apiKey, params.limits);
    case "pi-json":
      return renderPiModels(params.existing, params.endpoint, params.model, params.fileLabel, params.apiKey, params.limits);
    case "hermes-yaml":
      return renderHermesConfig(params.existing, params.endpoint, params.fileLabel, params.apiKey);
    case "goose-json":
      return renderGooseProvider(params.existing, params.endpoint, params.model, params.fileLabel, params.apiKey, params.limits);
  }
}
