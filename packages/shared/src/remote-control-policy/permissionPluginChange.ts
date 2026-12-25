import type { PermissionPresentation, PermissionTarget } from "./permissionPresentationTypes.js";
import { describeSecretReadRequest } from "./permissionSecretRead.js";

/** The asks that no mode or rule can skip: a secret-file read or a plugin change. */
export function describeGuardedPermissionRequest(params: {
  toolName: string | null | undefined;
  input: unknown;
  reason?: string | null;
}): PermissionPresentation | undefined {
  return describeSecretReadRequest(params) ?? describePluginChangeRequest(params);
}

/**
 * The permission service's reason for a PluginManager change (`PLUGIN_CHANGE_REASON` in
 * apps/orvlet-cli/packages/core/src/tool/executor/plugin-change-permission.ts;
 * specs/plugin-manager-tool.md "Approval").
 */
export const PLUGIN_CHANGE_PERMISSION_REASON = "Orvlet asks before changing plugins";

const TITLES: Record<string, string> = {
  install: "permission.title.pluginInstall",
  enable: "permission.title.pluginEnable",
  disable: "permission.title.pluginDisable",
  remove: "permission.title.pluginRemove",
};
const MAX_TARGET_CHARS = 400;
const MAX_TARGETS = 24;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function entry(kind: PermissionTarget["kind"], labelId: string, value: string): PermissionTarget {
  return {
    kind,
    label: { id: labelId },
    value: value.length > MAX_TARGET_CHARS ? `${value.slice(0, MAX_TARGET_CHARS - 1)}…` : value,
  };
}

function serverLine(server: Record<string, unknown>): string {
  const name = text(server.name) ?? "server";
  const run = text(server.url) ?? [text(server.command) ?? "", ...strings(server.args)].join(" ").trim();
  return run ? `${name}: ${run}` : name;
}

/** The whole plan as text, shown on request ("Show the code"). */
function planText(plan: Record<string, unknown>): string {
  const lines: string[] = [text(plan.summary) ?? ""];
  for (const raw of Array.isArray(plan.plugins) ? plan.plugins : []) {
    if (!isRecord(raw)) continue;
    lines.push("", `${text(raw.id) ?? "plugin"}${text(raw.version) ? ` ${text(raw.version)}` : ""}`, `  from ${text(raw.source) ?? "unknown"}`);
    if (text(raw.marketplaceSource)) lines.push(`  marketplace ${text(raw.marketplaceSource)}`);
    if (raw.componentsKnown !== true) lines.push(`  ${text(raw.note) ?? "Its components are not known yet."}`);
    for (const [label, key] of [["skills", "skills"], ["commands", "commands"], ["agents", "agents"]] as const) {
      const names = strings(raw[key]);
      if (names.length) lines.push(`  ${label}: ${names.join(", ")}`);
    }
    for (const hook of Array.isArray(raw.hooks) ? raw.hooks : []) {
      if (!isRecord(hook)) continue;
      lines.push(`  hook ${text(hook.event) ?? ""}${text(hook.matcher) ? ` (${text(hook.matcher)})` : ""}: ${text(hook.command) ?? ""}`);
    }
    for (const server of Array.isArray(raw.mcpServers) ? raw.mcpServers : []) {
      if (isRecord(server)) lines.push(`  MCP server ${serverLine(server)}`);
    }
    for (const server of Array.isArray(raw.lspServers) ? raw.lspServers : []) {
      if (isRecord(server)) lines.push(`  language server ${serverLine(server)}`);
    }
  }
  return lines.join("\n").trim();
}

/**
 * "Allow Orvlet to install a plugin?" with the plugin, where its files come from and every hook and
 * server command, or undefined when the request is not a plugin change.
 */
export function describePluginChangeRequest(params: {
  toolName: string | null | undefined;
  input: unknown;
  reason?: string | null;
}): PermissionPresentation | undefined {
  if (params.toolName?.trim() !== "PluginManager" || !isRecord(params.input)) return undefined;
  const action = text(params.input.action);
  const titleId = action ? TITLES[action] : undefined;
  if (!titleId) return undefined;
  const plan = isRecord(params.input.plan) ? params.input.plan : undefined;
  const targets: PermissionTarget[] = [];
  const plugin = text(params.input.plugin);
  if (plugin) targets.push(entry("tool", "permission.target.plugin", plugin));
  for (const raw of Array.isArray(plan?.plugins) ? plan.plugins : []) {
    if (!isRecord(raw)) continue;
    const id = text(raw.id) ?? "plugin";
    if (id !== plugin) targets.push(entry("tool", "permission.target.plugin", id));
    targets.push(entry("program", "permission.target.pluginSource", text(raw.source) ?? "unknown"));
    if (raw.componentsKnown !== true && text(raw.note)) {
      targets.push(entry("text", "permission.target.pluginNote", text(raw.note)!));
    }
    for (const hook of Array.isArray(raw.hooks) ? raw.hooks : []) {
      if (!isRecord(hook)) continue;
      targets.push(
        entry("command", "permission.target.pluginHook", `${text(hook.event) ?? ""}${text(hook.matcher) ? ` (${text(hook.matcher)})` : ""}: ${text(hook.command) ?? ""}`),
      );
    }
    for (const server of [...(Array.isArray(raw.mcpServers) ? raw.mcpServers : []), ...(Array.isArray(raw.lspServers) ? raw.lspServers : [])]) {
      if (isRecord(server)) targets.push(entry("command", "permission.target.pluginServer", serverLine(server)));
    }
  }
  const code = plan ? planText(plan) : undefined;
  return {
    category: "pluginChange",
    action: { id: "permission.action.pluginChange" },
    title: { id: titleId },
    risk: { id: "permission.risk.pluginChange" },
    targets: targets.slice(0, MAX_TARGETS),
    ...(code ? { code } : {}),
    highRisk: true,
  };
}
