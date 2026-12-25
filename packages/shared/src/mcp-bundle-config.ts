/**
 * Pure MCP Bundle logic: version ranges, compatibility, the user_config form model and the
 * mcp_config substitution that produces an MCP server entry (specs/mcp-bundles.md).
 */
import {
  formatMcpCredentialReference,
  mcpBundleCredentialKey,
  type McpBundleCompatibility,
  type McpBundleManifest,
  type McpBundleRuntimeKind,
  type McpBundleRuntimeProbe,
  type McpBundleUserConfigField,
  type McpBundleUserConfigValue,
} from "./mcp-bundle.js";

// ── Version ranges ──

type Version = [number, number, number];

function parseVersion(value: string): Version | null {
  const match = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?/u.exec(value.trim());
  if (!match) return null;
  return [Number(match[1]), Number(match[2] ?? 0), Number(match[3] ?? 0)];
}

function compareVersions(left: Version, right: Version): number {
  for (let index = 0; index < 3; index += 1) {
    const difference = (left[index] ?? 0) - (right[index] ?? 0);
    if (difference !== 0) return difference < 0 ? -1 : 1;
  }
  return 0;
}

type Comparator = (version: Version) => boolean;

function wildcardComparator(body: string, negate: boolean): Comparator | null {
  const parts = body.split(".");
  const fixed: number[] = [];
  for (const part of parts) {
    if (part === "*" || part === "x" || part === "X") break;
    if (!/^\d+$/u.test(part)) return null;
    fixed.push(Number(part));
  }
  return (version) => {
    const matches = fixed.every((value, index) => version[index] === value);
    return negate ? !matches : matches;
  };
}

function parseComparator(token: string): Comparator | null {
  const match = /^(>=|<=|==|!=|~=|>|<|=|\^|~)?\s*v?([0-9][0-9A-Za-z.*+-]*|[*xX])$/u.exec(token.trim());
  if (!match) return null;
  const operator = match[1] ?? "";
  const body = match[2] ?? "";
  if (body === "*" || /(^|\.)[*xX](\.|$)/u.test(body) || body.split(".").length < 3) {
    if (operator === "" || operator === "=" || operator === "==") return wildcardComparator(body, false);
    if (operator === "!=") return wildcardComparator(body, true);
  }
  const target = parseVersion(body);
  if (!target) return null;
  const segments = body.split(".").filter((part) => /^\d+/u.test(part)).length;
  switch (operator) {
    case ">=":
      return (version) => compareVersions(version, target) >= 0;
    case ">":
      return (version) => compareVersions(version, target) > 0;
    case "<=":
      return (version) => compareVersions(version, target) <= 0;
    case "<":
      return (version) => compareVersions(version, target) < 0;
    case "!=":
      return (version) => compareVersions(version, target) !== 0;
    case "^": {
      const upper: Version =
        target[0] > 0 ? [target[0] + 1, 0, 0] : target[1] > 0 ? [0, target[1] + 1, 0] : [0, 0, target[2] + 1];
      return (version) => compareVersions(version, target) >= 0 && compareVersions(version, upper) < 0;
    }
    case "~":
    case "~=": {
      const upper: Version =
        operator === "~=" && segments >= 3
          ? [target[0], target[1] + 1, 0]
          : operator === "~=" || segments < 2
            ? [target[0] + 1, 0, 0]
            : [target[0], target[1] + 1, 0];
      return (version) => compareVersions(version, target) >= 0 && compareVersions(version, upper) < 0;
    }
    default:
      return (version) => compareVersions(version, target) === 0;
  }
}

/**
 * Checks `version` against an npm-style (`>=16 <20`, `^1.2`, `1.x`, `||`) or Python-style
 * (`>=3.8,<4.0`, `==3.11.*`) range. Returns null when the range cannot be parsed.
 */
export function satisfiesMcpBundleVersionRange(version: string, range: string): boolean | null {
  const parsedVersion = parseVersion(version);
  if (!parsedVersion) return null;
  const alternatives = range.split("||");
  let anyParsed = false;
  for (const alternative of alternatives) {
    const tokens = alternative
      .replace(/(>=|<=|==|!=|~=|>|<|=|\^|~)\s+/gu, "$1")
      .split(/[\s,]+/u)
      .filter(Boolean);
    if (tokens.length === 0) {
      if (alternatives.length === 1) return true;
      continue;
    }
    const comparators = tokens.map(parseComparator);
    if (comparators.some((comparator) => comparator === null)) return null;
    anyParsed = true;
    if (comparators.every((comparator) => comparator?.(parsedVersion))) return true;
  }
  return anyParsed ? false : null;
}

// ── Compatibility ──

export function requiredMcpBundleRuntime(manifest: McpBundleManifest): McpBundleRuntimeKind | "none" {
  switch (manifest.server.type) {
    case "node":
      return "node";
    case "python":
      return "python";
    case "uv":
      return "uv";
    default:
      return "none";
  }
}

const RUNTIME_LABELS: Record<McpBundleRuntimeKind, string> = { node: "Node.js", python: "Python", uv: "uv" };

/**
 * Chooses a runtime from observed candidates (in preference order) and reports what blocks the
 * install. Orvlet never installs a runtime.
 */
export function evaluateMcpBundleCompatibility(input: {
  manifest: McpBundleManifest;
  platform: string;
  candidates: McpBundleRuntimeProbe[];
}): McpBundleCompatibility {
  const { manifest, platform } = input;
  const problems: string[] = [];
  const notes: string[] = [];
  const declared = manifest.compatibility?.platforms;
  const platformSupported = !declared || declared.length === 0 || declared.includes(platform as never);
  if (!platformSupported) {
    problems.push(`This bundle supports ${declared?.join(", ")}, not ${platform}.`);
  }
  const required = requiredMcpBundleRuntime(manifest);
  const range =
    required === "node"
      ? manifest.compatibility?.runtimes?.node
      : required === "python"
        ? manifest.compatibility?.runtimes?.python
        : undefined;
  const candidates = input.candidates.filter((candidate) => candidate.kind === required);
  let selected: McpBundleRuntimeProbe | undefined;
  if (required !== "none") {
    let rangeUnreadable = false;
    for (const candidate of candidates) {
      if (!candidate.available) continue;
      if (!range || !candidate.version) {
        selected = candidate;
        break;
      }
      const satisfied = satisfiesMcpBundleVersionRange(candidate.version, range);
      if (satisfied === null) {
        rangeUnreadable = true;
        break;
      }
      if (satisfied) {
        selected = candidate;
        break;
      }
    }
    if (rangeUnreadable) {
      problems.push(`The required ${RUNTIME_LABELS[required]} version "${range}" could not be read.`);
    } else if (!selected) {
      const found = candidates
        .filter((candidate) => candidate.available)
        .map((candidate) => `${candidate.command} ${candidate.version ?? ""}`.trim());
      problems.push(
        `${RUNTIME_LABELS[required]}${range ? ` ${range}` : ""} was not found${
          required === "node" ? "" : " on PATH"
        }${found.length > 0 ? ` (found: ${found.join(", ")})` : ""}. Orvlet does not install runtimes.`,
      );
    }
    if (required === "uv") {
      notes.push("uv downloads the Python dependencies declared by the bundle the first time it starts.");
    }
  }
  const clientConstraints = Object.entries(manifest.compatibility ?? {}).filter(
    ([key, value]) => key !== "platforms" && key !== "runtimes" && typeof value === "string",
  );
  if (clientConstraints.length > 0) {
    notes.push(
      `Requirements for other apps are not checked: ${clientConstraints
        .map(([key, value]) => `${key} ${String(value)}`)
        .join(", ")}.`,
    );
  }
  return {
    compatible: problems.length === 0,
    platform: { current: platform, ...(declared ? { declared: [...declared] } : {}), supported: platformSupported },
    runtime: { required, ...(range ? { range } : {}), ...(selected ? { selected } : {}), candidates },
    problems,
    notes,
  };
}

// ── user_config form ──

export interface McpBundlePathVariables {
  home: string;
  desktop: string;
  documents: string;
  downloads: string;
  pathSeparator: string;
}

export function expandMcpBundlePathVariables(value: string, variables: McpBundlePathVariables): string {
  return value
    .replaceAll("${HOME}", variables.home)
    .replaceAll("${DESKTOP}", variables.desktop)
    .replaceAll("${DOCUMENTS}", variables.documents)
    .replaceAll("${DOWNLOADS}", variables.downloads)
    .replaceAll("${pathSeparator}", variables.pathSeparator)
    .replaceAll("${/}", variables.pathSeparator);
}

export function buildMcpBundleUserConfigFields(
  manifest: McpBundleManifest,
  variables: McpBundlePathVariables,
): McpBundleUserConfigField[] {
  return Object.entries(manifest.user_config ?? {}).map(([key, option]) => {
    let defaultValue: McpBundleUserConfigValue | undefined = option.default;
    if (typeof defaultValue === "string") {
      defaultValue = expandMcpBundlePathVariables(defaultValue, variables);
    } else if (Array.isArray(defaultValue)) {
      defaultValue = defaultValue.map((entry) => expandMcpBundlePathVariables(entry, variables));
    }
    if (option.multiple && typeof defaultValue === "string") defaultValue = [defaultValue];
    return {
      key,
      type: option.type,
      title: option.title,
      ...(option.description ? { description: option.description } : {}),
      required: option.required === true,
      // Sensitive defaults are not shown or stored as defaults.
      sensitive: option.sensitive === true,
      multiple: option.multiple === true,
      ...(option.min !== undefined ? { min: option.min } : {}),
      ...(option.max !== undefined ? { max: option.max } : {}),
      ...(defaultValue !== undefined && option.sensitive !== true ? { defaultValue } : {}),
    };
  });
}

function isEmptyValue(value: McpBundleUserConfigValue | undefined): boolean {
  if (value === undefined) return true;
  if (typeof value === "string") return value.trim() === "";
  if (Array.isArray(value)) return value.every((entry) => entry.trim() === "");
  return false;
}

/**
 * Validates entered values against the form. `storedSecretKeys` are sensitive keys that already
 * have a stored secret (update), so leaving them out is allowed. Returns normalized values and
 * per-field English errors.
 */
export function validateMcpBundleUserConfig(input: {
  fields: McpBundleUserConfigField[];
  values: Record<string, McpBundleUserConfigValue>;
  secrets: Record<string, string>;
  storedSecretKeys?: readonly string[];
}): { values: Record<string, McpBundleUserConfigValue>; errors: Record<string, string> } {
  const errors: Record<string, string> = {};
  const values: Record<string, McpBundleUserConfigValue> = {};
  const known = new Set(input.fields.map((field) => field.key));
  for (const key of [...Object.keys(input.values), ...Object.keys(input.secrets)]) {
    if (!known.has(key)) errors[key] = "Unknown setting.";
  }
  for (const field of input.fields) {
    if (field.sensitive) {
      if (field.key in input.values) errors[field.key] = "Sensitive settings are stored as secrets.";
      const secret = input.secrets[field.key];
      const hasStored = input.storedSecretKeys?.includes(field.key) === true;
      if (field.required && (secret === undefined ? !hasStored : secret.trim() === "")) {
        errors[field.key] = `${field.title} is required.`;
      }
      continue;
    }
    if (field.key in input.secrets) errors[field.key] = "Only sensitive settings are stored as secrets.";
    const raw = input.values[field.key];
    if (isEmptyValue(raw)) {
      if (field.required) errors[field.key] = `${field.title} is required.`;
      continue;
    }
    switch (field.type) {
      case "number": {
        const number = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw.trim()) : Number.NaN;
        if (!Number.isFinite(number)) {
          errors[field.key] = `${field.title} must be a number.`;
        } else if (field.min !== undefined && number < field.min) {
          errors[field.key] = `${field.title} must be at least ${field.min}.`;
        } else if (field.max !== undefined && number > field.max) {
          errors[field.key] = `${field.title} must be at most ${field.max}.`;
        } else {
          values[field.key] = number;
        }
        break;
      }
      case "boolean":
        if (typeof raw !== "boolean") errors[field.key] = `${field.title} must be on or off.`;
        else values[field.key] = raw;
        break;
      case "file":
      case "directory": {
        const list = (Array.isArray(raw) ? raw : [String(raw)]).map((entry) => entry.trim()).filter(Boolean);
        if (!field.multiple && list.length > 1) errors[field.key] = `${field.title} takes one path.`;
        else values[field.key] = field.multiple ? list : (list[0] ?? "");
        break;
      }
      default:
        if (typeof raw !== "string") errors[field.key] = `${field.title} must be text.`;
        else values[field.key] = raw;
    }
  }
  return { values, errors };
}

// ── Server entry ──

export interface McpBundleServerLaunch {
  command: string;
  args: string[];
  env: Record<string, string>;
  cwd: string;
}

const USER_CONFIG_REFERENCE = /\$\{user_config\.([A-Za-z0-9_.-]{1,128})\}/gu;
const WHOLE_USER_CONFIG_REFERENCE = /^\$\{user_config\.([A-Za-z0-9_.-]{1,128})\}$/u;

function isAbsoluteCommandPath(command: string): boolean {
  return command.startsWith("/") || /^[A-Za-z]:[\\/]/u.test(command) || command.startsWith("\\\\");
}

/**
 * Builds the MCP server launch from the manifest's mcp_config. Sensitive values become credential
 * references; the Host replaces them when it hands the server to the agent.
 */
export function buildMcpBundleServerLaunch(input: {
  manifest: McpBundleManifest;
  bundleId: string;
  installDir: string;
  platform: string;
  variables: McpBundlePathVariables;
  values: Record<string, McpBundleUserConfigValue>;
  /** Sensitive keys that have a stored secret; other sensitive keys count as left empty. */
  secretKeys: readonly string[];
  runtime?: { kind: McpBundleRuntimeKind; command: string; env?: Record<string, string> };
}): McpBundleServerLaunch {
  const { manifest, installDir, variables } = input;
  const separator = variables.pathSeparator;
  const joinInstall = (relative: string) =>
    `${installDir}${separator}${relative.replace(/^\.?[\\/]/u, "").replaceAll("/", separator)}`;
  const base = manifest.server.mcp_config;
  const override = base?.platform_overrides?.[input.platform];
  let command = override?.command ?? base?.command ?? "";
  let args = [...(override?.args ?? base?.args ?? [])];
  const env: Record<string, string> = { ...base?.env, ...override?.env };
  if (!base && manifest.server.type === "uv") {
    command = "uv";
    args = ["run", "--directory", "${__dirname}", manifest.server.entry_point];
  }
  const userConfig = manifest.user_config ?? {};

  const valueOf = (key: string): string[] | undefined => {
    const option = userConfig[key];
    if (!option) return undefined;
    if (option.sensitive) {
      return input.secretKeys.includes(key)
        ? [formatMcpCredentialReference(mcpBundleCredentialKey(input.bundleId, key))]
        : undefined;
    }
    const value = input.values[key];
    if (value === undefined) return undefined;
    if (Array.isArray(value)) return value.length > 0 ? value : undefined;
    if (typeof value === "string" && value === "") return undefined;
    return [String(value)];
  };
  const substitute = (value: string): string =>
    expandMcpBundlePathVariables(value.replaceAll("${__dirname}", installDir), variables).replace(
      USER_CONFIG_REFERENCE,
      (_match, key: string) => (valueOf(key) ?? []).join(","),
    );

  const expandedArgs: string[] = [];
  for (const arg of args) {
    const whole = WHOLE_USER_CONFIG_REFERENCE.exec(arg);
    if (whole?.[1]) {
      const list = valueOf(whole[1]);
      if (list) expandedArgs.push(...list);
      continue;
    }
    expandedArgs.push(substitute(arg));
  }
  const expandedEnv: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    const whole = WHOLE_USER_CONFIG_REFERENCE.exec(value);
    if (whole?.[1] && valueOf(whole[1]) === undefined) continue;
    expandedEnv[key] = substitute(value);
  }

  command = substitute(command);
  if (input.runtime) {
    const runtimeCommands: Record<McpBundleRuntimeKind, readonly string[]> = {
      node: ["node"],
      python: ["python", "python3"],
      uv: ["uv"],
    };
    if (runtimeCommands[input.runtime.kind].includes(command.toLowerCase())) {
      command = input.runtime.command;
      Object.assign(expandedEnv, input.runtime.env ?? {});
    }
  }
  if (manifest.server.type === "binary") {
    if (!isAbsoluteCommandPath(command) && /[\\/]/u.test(command)) command = joinInstall(command);
  }
  return { command, args: expandedArgs, env: expandedEnv, cwd: installDir };
}
