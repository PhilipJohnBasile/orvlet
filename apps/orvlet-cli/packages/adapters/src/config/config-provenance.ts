import { isDeepStrictEqual } from "node:util";
import {
  DefaultRuntimeConfig,
  configProvenanceReportSchema,
  type ConfigProvenanceEntry,
  type ConfigProvenanceOrigin,
  type ConfigProvenanceReport,
  type RuntimeConfig,
  type RuntimeConfigPatch,
} from "@orvlet/contracts";
import type { PrioritizedConfig } from "./config-merger.js";

const LIMIT = 5000;
const safe = (value: string, max: number) => value.replace(/[\p{Cc}\p{Cf}]/gu, "").slice(0, max);
const segment = (parent: string, key: string) =>
  /^[A-Za-z_$][\w$]*$/u.test(key)
    ? `${parent}${parent ? "." : ""}${key}`
    : `${parent}[${JSON.stringify(key)}]`;
const system: ConfigProvenanceOrigin = { scope: "system", label: "System defaults" };
const unknown: ConfigProvenanceOrigin = { scope: "unknown", label: "Unknown source" };
const labels = {
  system: "System defaults",
  user: "User config",
  project: "Project config",
  env: "Environment",
  cli: "CLI/runtime override",
};
const envKeys: Record<string, string> = {
  STORAGE_DIR: "storage.dir",
  SESSION_DB_PATH: "storage.sessionDbPath",
  SESSION_DB: "storage.sessionDbPath",
  HTTP_PROXY: "network.httpProxy",
  NO_PROXY: "network.noProxy",
  AGENT_CA_CERT: "network.caCertFile",
  HTTP_TIMEOUT: "network.timeout",
  TIMEOUT: "network.timeout",
  LOG_FORMAT: "logging.format",
  MAX_TOOL_CONCURRENCY: "toolConcurrency.maxConcurrency",
};

function flatten(value: unknown): { values: Map<string, unknown>; truncated: boolean } {
  const values = new Map<string, unknown>();
  const seen = new Set<object>();
  let truncated = false;
  const visit = (item: unknown, path: string, depth: number) => {
    if (values.size >= LIMIT || depth > 12 || path.length > 1024) {
      truncated = true;
      return;
    }
    if (item && typeof item === "object" && !Array.isArray(item)) {
      if (seen.has(item)) {
        truncated = true;
        return;
      }
      seen.add(item);
      const keys = Object.keys(item);
      if (keys.length === 0 && path) values.set(path, item);
      for (const key of keys) {
        if (values.size >= LIMIT) {
          truncated = true;
          break;
        }
        visit((item as Record<string, unknown>)[key], segment(path, key), depth + 1);
      }
      seen.delete(item);
    } else if (path) values.set(path, item);
  };
  visit(value, "", 0);
  return { values, truncated };
}

const visible = new Set([
  "modelStream.idleTimeoutMs",
  "permission.mode",
  "permission.autoApproveHighRisk",
  "permission.allowMediumRiskInAuto",
  "network.timeout",
  "features.compact",
  "features.rewind",
  "features.subagent",
  "features.memory",
  "features.skill",
  "features.mcp",
  "memory.use",
  "subagents.maxDepth",
  "subagents.maxConcurrent",
  "subagents.maxSpawns",
  "subagents.maxWebSearches",
  "subagents.delegation",
  "subagents.effort",
  "plugins.enabled",
  "skills.enabled",
  "skills.includeInstructions",
  "skills.includeBundled",
  "skills.inlineShell",
  "skills.metadataBudget",
  "logging.level",
  "logging.format",
  "history.persistence",
  "history.maxBytes",
  "toolConcurrency.maxConcurrency",
  "hooks.enabled",
  "hooks.timeoutMs",
  "ui.locale",
  "ui.theme",
]);
function display(key: string, value: unknown): Pick<ConfigProvenanceEntry, "value" | "redacted"> {
  if (value === undefined) return { value: "(unset)", redacted: false };
  if (
    visible.has(key) &&
    (typeof value === "boolean" || typeof value === "number" || typeof value === "string")
  ) {
    // Strings are schema-constrained enum settings. Unknown/custom values are never implicitly safe.
    const allowedStrings = new Set([
      "build",
      "plan",
      "yolo",
      "debug",
      "info",
      "warn",
      "error",
      "text",
      "json",
      "auto",
      "en",
      "en-US",
      "light",
      "dark",
      "system",
    ]);
    if (typeof value !== "string" || allowedStrings.has(value))
      return { value: safe(String(value), 512), redacted: false };
  }
  return {
    value: Array.isArray(value)
      ? `[redacted array: ${value.length} items]`
      : value && typeof value === "object"
        ? "[redacted object]"
        : "[redacted]",
    redacted: true,
  };
}

type Trace = { sources: ConfigProvenanceOrigin[]; operation: "assigned" | "merged" };
/** Derived from callbacks of the real merge; never reads files or changes accepted values. */
export function createConfigProvenance(env: Record<string, string | undefined>) {
  let prior = new Map<string, unknown>();
  const traces = new Map<string, Trace>();
  const resets = new Map<string, ConfigProvenanceOrigin>();
  let truncated = false;
  const variables = new Map<string, string>();
  for (const [name, value] of Object.entries(env)) {
    const key = name.startsWith("ORVLET_") && envKeys[name.slice(7)];
    if (key && value !== undefined) variables.set(key, name);
  }
  const origin = (scope: string, path?: string, key?: string): ConfigProvenanceOrigin => ({
    scope: scope in labels ? (scope as ConfigProvenanceOrigin["scope"]) : "unknown",
    label:
      scope === "env" && key && variables.has(key)
        ? `Environment: ${variables.get(key)}`
        : (labels[scope as keyof typeof labels] ?? "Unknown source"),
    ...(path ? { path: safe(path, 2048) } : {}),
  });
  return {
    observe(layer: PrioritizedConfig, applied: RuntimeConfigPatch, result: RuntimeConfigPatch) {
      const after = flatten(result);
      const input = flatten(applied);
      truncated ||= after.truncated || input.truncated;
      for (const key of prior.keys())
        if (!after.values.has(key)) {
          resets.set(key, origin(layer.scope, layer.sourcePath, key));
          traces.delete(key);
        }
      for (const [key, value] of after.values) {
        const source = origin(layer.scope, layer.sourcePath, key);
        const explicit = input.values.has(key);
        const additive = key === "plugins.dirs" || key.startsWith("hooks.events.");
        if (
          explicit &&
          additive &&
          Array.isArray(value) &&
          Array.isArray(input.values.get(key)) &&
          (input.values.get(key) as unknown[]).length > 0 &&
          !(key.startsWith("hooks.events.") && applied.hooks?.enabled === false)
        ) {
          const contributors = [...(traces.get(key)?.sources ?? []), source];
          traces.set(key, {
            sources: contributors.slice(-16),
            operation: contributors.length > 1 ? "merged" : "assigned",
          });
          truncated ||= contributors.length > 16;
        } else if (explicit && isDeepStrictEqual(input.values.get(key), value)) {
          traces.set(key, { sources: [source], operation: "assigned" });
        } else if (!prior.has(key) || !isDeepStrictEqual(prior.get(key), value)) {
          // A merger-derived value (e.g. hooks.enabled OR) can differ from the declaration.
          traces.set(key, { sources: [source], operation: "merged" });
        }
      }
      prior = after.values;
    },
    finish(input: {
      config: RuntimeConfig;
      mcpOrigins: Record<string, { scope: string; path?: string }>;
      files: ConfigProvenanceReport["files"];
      diagnostics: Array<{ code: string; filePath?: string; path?: string }>;
    }): ConfigProvenanceReport {
      const final = flatten(input.config);
      const defaults = flatten(DefaultRuntimeConfig).values;
      truncated ||= final.truncated;
      // The factory resolves named MCP servers after the generic merge with different precedence.
      for (const [name, source] of Object.entries(input.mcpOrigins)) {
        const prefix = segment("mcp.servers", name);
        for (const key of final.values.keys())
          if (key === prefix || key.startsWith(`${prefix}.`) || key.startsWith(`${prefix}[`)) {
            traces.set(key, {
              sources: [origin(source.scope, source.path)],
              operation: "assigned",
            });
            prior.set(key, final.values.get(key));
          }
      }
      const entries: ConfigProvenanceEntry[] = [];
      let bytes = 0;
      for (const [key, value] of [...final.values].sort(([a], [b]) => a.localeCompare(b))) {
        const trace = traces.get(key);
        const fallback = !prior.has(key) || !isDeepStrictEqual(prior.get(key), value);
        const isDefault = defaults.has(key) && isDeepStrictEqual(defaults.get(key), value);
        const known = !fallback && trace;
        const entry: ConfigProvenanceEntry = {
          key: safe(key, 1024),
          ...display(key, value),
          state:
            value === undefined
              ? "unset"
              : known
                ? trace.sources.every((s) => s.scope === "system")
                  ? "default"
                  : "set"
                : isDefault
                  ? "default"
                  : "unknown",
          operation: known ? trace.operation : isDefault ? "default-fallback" : "unknown",
          sources: known ? trace.sources : isDefault ? [system] : [unknown],
          ...(!known && resets.has(key) ? { resetBy: resets.get(key)! } : {}),
        };
        bytes += JSON.stringify(entry).length;
        if (entries.length >= 1000 || bytes > 48_000) {
          truncated = true;
          break;
        }
        entries.push(entry);
      }
      const files = input.files
        .slice(0, 100)
        .map((file) => ({ ...file, path: safe(file.path, 2048) }));
      const diagnostics = input.diagnostics.slice(0, 100).map((item) => ({
        code: safe(item.code, 96),
        ...(item.filePath ? { path: safe(item.filePath, 2048) } : {}),
        ...(item.path ? { key: safe(item.path, 1024) } : {}),
        summary:
          item.code === "config_project_hooks_pending_trust"
            ? "Project hooks are withheld pending workspace trust."
            : item.code === "config_mcp_server_invalid"
              ? "An invalid MCP server declaration was skipped."
              : item.code === "config_project_keys_ignored"
                ? "Project configuration keys were ignored: user-only, or folder trust needed."
                : "Configuration file could not be loaded or validated.",
      }));
      while (JSON.stringify({ entries, files, diagnostics }).length > 64_000) {
        if (diagnostics.length) diagnostics.pop();
        else if (files.length) files.pop();
        else entries.pop();
        truncated = true;
      }
      truncated ||=
        input.files.length > files.length || input.diagnostics.length > diagnostics.length;
      return configProvenanceReportSchema.parse({
        version: 1,
        domain: "cli-runtime-config-startup",
        entries,
        files,
        diagnostics,
        truncated,
        totalEntries: final.values.size,
      });
    },
  };
}
