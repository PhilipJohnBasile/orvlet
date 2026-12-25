import { createHash } from "node:crypto";
import type { MarketplacePluginPreview } from "@orvlet/adapters/plugins";
import {
  PluginManagerError,
  type PluginChangePlan,
  type PluginManagerContentReview,
  type PluginMetadata,
  type PluginPlanEntry,
} from "@orvlet/contracts";
import { OFFICIAL_NODE_REPL_HOST_PLUGIN_NAME } from "./app/official-plugin-definitions.js";

export const REMOTE_NOTE = "Its files are downloaded when you approve; its components are shown before it can run.";

/** Keep the report shown in the approval bounded while retaining the complete report on the plan. */
export function contentReviewApprovalSummary(report: PluginManagerContentReview): string {
  const lines = ["", "Content review report (local pattern scan; not a trust or malware verdict):"];
  let remaining = 80;
  for (const plugin of report.plugins) {
    const opaque = plugin.files.filter((file) => file.inspection !== "text");
    lines.push(`- ${plugin.id}: ${plugin.files.length} files; digest ${plugin.digest}; ${plugin.complete ? "coverage complete" : "coverage incomplete"}; ${plugin.findings.length} findings; ${opaque.length} opaque/Git-metadata files.`);
    if (plugin.findings.length === 0) lines.push("  No listed patterns found.");
    for (const file of opaque) {
      if (remaining-- <= 0) break;
      lines.push(`  Uninspected: ${file.path} (${file.bytes} bytes, mode ${file.mode.toString(8)}, ${file.inspection}).`);
    }
    for (const finding of plugin.findings) {
      if (remaining-- <= 0) break;
      lines.push(`  ${finding.path}:${finding.line} [${finding.rule}] ${finding.explanation}`);
    }
    for (const issue of plugin.issues) {
      if (remaining-- <= 0) break;
      lines.push(`  Coverage issue: ${issue.path}: ${issue.reason}`);
    }
    if (remaining <= 0) break;
  }
  const reported = lines.length - 2;
  const total = report.plugins.reduce((sum, plugin) => sum + plugin.findings.length + plugin.issues.length + plugin.files.filter((file) => file.inspection !== "text").length, 0);
  if (reported < total) lines.push(`  Additional report entries omitted from this approval summary: ${total - reported}. The complete report remains attached to this plan.`);
  lines.push("Opaque files and Git metadata are hash-bound but their behavior is not inspected. A clean scan is not a security guarantee.");
  return lines.join("\n");
}

export function parsePluginId(plugin: string): { name: string; marketplace: string } {
  const at = plugin.lastIndexOf("@");
  if (at <= 0 || at === plugin.length - 1) throw new PluginManagerError(`Use the form name@marketplace: ${plugin}`);
  return { name: plugin.slice(0, at), marketplace: plugin.slice(at + 1) };
}

export function describeMarketplaceSource(source: Record<string, unknown>): string {
  const kind = typeof source.source === "string" ? source.source : "unknown";
  if (kind === "github" && typeof source.repo === "string") return `github:${source.repo}`;
  if (typeof source.url === "string") return `${kind}:${source.url}`;
  if (typeof source.path === "string") return `${kind}:${source.path}`;
  if (typeof source.package === "string") return `${kind}:${source.package}`;
  return kind;
}

export function isVisible(id: string): boolean {
  return !id.startsWith(`${OFFICIAL_NODE_REPL_HOST_PLUGIN_NAME}@`);
}

export function digestOf(plan: Omit<PluginChangePlan, "digest">): string {
  return createHash("sha256").update(JSON.stringify(plan)).digest("hex");
}

export function entryFromPreview(input: {
  id: string;
  marketplace: string;
  marketplaceSource?: string;
  preview: MarketplacePluginPreview;
  installed: boolean;
  enabled: boolean;
}): PluginPlanEntry {
  const { preview } = input;
  const complete = preview.local && preview.errors.length === 0;
  return {
    id: input.id,
    marketplace: input.marketplace,
    ...(preview.version ? { version: preview.version } : {}),
    ...(preview.description ? { description: preview.description.slice(0, 500) } : {}),
    ...(input.marketplaceSource ? { marketplaceSource: input.marketplaceSource } : {}),
    source: preview.origin,
    installed: input.installed,
    enabled: input.enabled,
    componentsKnown: complete,
    ...(!preview.local
      ? { note: REMOTE_NOTE }
      : preview.errors.length
        ? { note: `Some of its files could not be read (${preview.errors.slice(0, 3).join("; ")}); it is not enabled until they can be shown.` }
        : {}),
    skills: preview.skills,
    commands: preview.commands,
    agents: preview.agents,
    hooks: preview.hooks,
    mcpServers: preview.mcpServers,
    lspServers: preview.lspServers,
  };
}

/** A loaded plugin whose files could not be previewed: only what the loader already knows. */
export function entryFromMetadata(plugin: PluginMetadata, marketplaceSource?: string): PluginPlanEntry {
  const names = (kind: string) =>
    plugin.components.filter((group) => group.kind === kind).flatMap((group) => group.items.map((item) => item.name));
  return {
    id: plugin.id,
    marketplace: plugin.marketplace,
    ...(plugin.version ? { version: plugin.version } : {}),
    ...(plugin.description ? { description: plugin.description.slice(0, 500) } : {}),
    ...(marketplaceSource ? { marketplaceSource } : {}),
    source: plugin.rootPath,
    installed: true,
    enabled: plugin.enabled,
    componentsKnown: plugin.mcpServerNames.length === 0,
    ...(plugin.mcpServerNames.length ? { note: "Its MCP server commands could not be read from its files." } : {}),
    skills: names("skill"),
    commands: names("command"),
    agents: names("agent"),
    hooks: plugin.hookDetails.map((hook) => ({
      event: hook.event,
      ...(hook.matcher !== undefined ? { matcher: hook.matcher } : {}),
      command: [hook.command, ...(hook.args ?? [])].join(" "),
    })),
    mcpServers: plugin.mcpServerNames.map((name) => ({ name })),
    lspServers: [],
  };
}
