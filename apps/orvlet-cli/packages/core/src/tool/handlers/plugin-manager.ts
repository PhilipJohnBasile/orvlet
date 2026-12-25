// ============================================================
// PluginManager Tool Handler (specs/plugin-manager-tool.md)
// ============================================================
// list / search / info read local plugin state. install / enable / disable / remove resolve a plan
// first (resolveInput), so the approval, the hooks and the handler see the same plan; the approval
// always asks (plugin-change-permission.ts) and the port refuses when the state changed since.

import {
  PLUGIN_MANAGER_TOOL_NAME,
  PluginManagerError,
  PluginManagerInputJsonSchema,
  PluginManagerInputSchema,
  PluginManagerOutputJsonSchema,
  PluginManagerOutputSchema,
  isPluginManagerChangeAction,
  type ModelMessageContent,
  type PluginChangePlan,
  type PluginManagerOutput,
  type PluginManagerPort,
} from "@orvlet/contracts";
import type { ToolEntry, ToolHandler, ToolInputResolutionResult, ToolRuntimePermissionCapability } from "../types.js";

const PLUGIN_MANAGER_TIMEOUT_MS = 10 * 60_000;
const PLUGIN_MANAGER_MODEL_BYTES = 40_000;

const DESCRIPTION = [
  "Manages the user's Orvlet plugins on this machine.",
  "",
  "- list: installed plugins (enabled or not) and the marketplaces the user added.",
  "- search: find plugins by words in the marketplaces the user added (local; nothing is downloaded).",
  "- info: what installing or enabling a plugin would add: its source, skills, commands, agents, hooks and MCP servers.",
  "- install, enable, disable, remove: change a plugin. The user must approve every change in Orvlet and sees exactly what it runs; you cannot approve it and there is no way around it. If the user declines, do not retry.",
  "- Plugins are named name@marketplace. Adding or refreshing marketplaces is done by the user in Settings → Plugins.",
  "- Changes apply to tasks started afterwards, not to this task.",
  "- Proposing a plugin: when the task would clearly benefit from a plugin that is not installed, run search (and info), tell the user in your reply which plugin and why, then call install so Orvlet shows the approval prompt (Allow once / Deny). Never install without that prompt, never propose when search finds nothing relevant, and do not ask again after a decline.",
].join("\n");

const READ_PERMISSION: NonNullable<ToolEntry["permission"]> = {
  permission: "plugins.manage",
  reason: "PluginManager list, search and info only read local plugin state",
  riskLevel: "low",
  sideEffectScope: "none",
  needsApproval: false,
  patternSources: ["toolName"],
  alwaysAllowPatternSources: ["toolName"],
  denyPriority: "beforeAsk",
};

function failure(action: PluginManagerOutput["action"], message: string): PluginManagerOutput {
  return { status: "failed", action, message };
}

function describePlan(plan: PluginChangePlan): string[] {
  const lines = [plan.summary];
  for (const entry of plan.plugins) {
    lines.push(`- ${entry.id}${entry.version ? ` ${entry.version}` : ""}: from ${entry.source}`);
    if (!entry.componentsKnown) {
      lines.push(`  ${entry.note ?? "Its components are not known until its files are downloaded."}`);
      continue;
    }
    const parts: string[] = [];
    if (entry.skills.length) parts.push(`skills: ${entry.skills.join(", ")}`);
    if (entry.commands.length) parts.push(`commands: ${entry.commands.map((name) => `/${name}`).join(", ")}`);
    if (entry.agents.length) parts.push(`agents: ${entry.agents.join(", ")}`);
    if (parts.length) lines.push(`  ${parts.join("; ")}`);
    for (const hook of entry.hooks) lines.push(`  hook ${hook.event}${hook.matcher ? ` (${hook.matcher})` : ""}: ${hook.command}`);
    for (const server of entry.mcpServers) {
      lines.push(`  MCP server ${server.name}: ${server.url ?? [server.command ?? "", ...(server.args ?? [])].join(" ").trim()}`);
    }
    for (const server of entry.lspServers) lines.push(`  language server ${server.name}: ${server.command ?? ""}`);
  }
  return lines;
}

export function formatPluginManagerModelContent(output: unknown): ModelMessageContent {
  const parsed = PluginManagerOutputSchema.safeParse(output);
  if (!parsed.success) return "PluginManager returned an invalid result.";
  const data = parsed.data;
  const lines = [data.message];
  if (data.installed) {
    lines.push(
      data.installed.length
        ? `Installed plugins:\n${data.installed
            .map((plugin) => `- ${plugin.id}${plugin.version ? ` ${plugin.version}` : ""} (${plugin.enabled ? "enabled" : "disabled"})${plugin.description ? `: ${plugin.description}` : ""}${plugin.components.length ? ` [${plugin.components.join(", ")}]` : ""}`)
            .join("\n")}`
        : "No plugins are installed.",
    );
  }
  if (data.marketplaces) {
    lines.push(
      data.marketplaces.length
        ? `Marketplaces:\n${data.marketplaces
            .map((marketplace) => `- ${marketplace.id} (${marketplace.source})${marketplace.fetched ? `: ${marketplace.pluginCount} plugins` : ": not fetched yet; the user can refresh it in Settings → Plugins"}`)
            .join("\n")}`
        : "No marketplaces are added. The user can add one in Settings → Plugins.",
    );
  }
  if (data.results) {
    lines.push(
      data.results.length
        ? data.results
            .map((hit) => `- ${hit.id}${hit.version ? ` ${hit.version}` : ""}${hit.installed ? " (installed)" : ""}${hit.description ? `: ${hit.description}` : ""}`)
            .join("\n")
        : "No plugin matches.",
    );
  }
  if (data.plan) lines.push(...describePlan(data.plan));
  if (data.diagnostics?.length) lines.push(`Diagnostics:\n${data.diagnostics.map((line) => `- ${line}`).join("\n")}`);
  return lines.join("\n");
}

/** Mutating actions: critical, never read-only, never in plan mode, always ask. */
function resolvePluginManagerPermission(input: unknown): ToolRuntimePermissionCapability | undefined {
  const action = (input as { action?: unknown } | null)?.action;
  if (!isPluginManagerChangeAction(action)) return undefined;
  // A resolved no-change plan runs nothing; the handler still refuses if the state changed.
  const plan = (input as { plan?: { action?: unknown; noChange?: unknown } } | null)?.plan;
  if (plan?.noChange === true && plan.action === action) return undefined;
  return {
    readOnly: false,
    destructive: action === "remove",
    allowedInPlanMode: false,
    needsApproval: true,
    riskLevel: "critical",
    sideEffectScope: "system",
    permission: {
      ...READ_PERMISSION,
      reason: "PluginManager changes plugins that run code on this machine",
      riskLevel: "critical",
      sideEffectScope: "system",
      needsApproval: true,
      alwaysAsk: true,
    },
  };
}

export function createPluginManagerToolEntry(port: PluginManagerPort): ToolEntry {
  const resolveInput = async (
    input: unknown,
    context: { workingDirectory?: string },
  ): Promise<ToolInputResolutionResult> => {
    const parsed = PluginManagerInputSchema.safeParse(input);
    if (!parsed.success) return { result: true, input };
    const { plan: _ignored, ...rest } = parsed.data;
    if (!isPluginManagerChangeAction(rest.action)) return { result: true, input: rest };
    if (!rest.plugin) {
      return { result: false, errorCode: 1, message: `${rest.action} needs a plugin (name@marketplace).` };
    }
    try {
      const plan = await port.plan({
        workingDirectory: context.workingDirectory ?? process.cwd(),
        action: rest.action,
        plugin: rest.plugin,
      });
      if (plan.contentReview && !plan.contentReview.complete) {
        return {
          result: false,
          errorCode: 1,
          message: "Plugin content review is incomplete. Nothing was installed; review the reported coverage issues in Settings → Plugins.",
        };
      }
      return { result: true, input: { ...rest, plan } };
    } catch (error) {
      return {
        result: false,
        errorCode: 1,
        message: error instanceof Error ? error.message : String(error),
      };
    }
  };

  const handler: ToolHandler = async (input, context) => {
    const parsed = PluginManagerInputSchema.parse(input);
    const workingDirectory = context.workingDirectory;
    try {
      switch (parsed.action) {
        case "list": {
          const listing = await port.list({ workingDirectory });
          return {
            status: "success",
            action: "list",
            message: `${listing.installed.length} installed plugin${listing.installed.length === 1 ? "" : "s"}, ${listing.marketplaces.length} marketplace${listing.marketplaces.length === 1 ? "" : "s"}.`,
            installed: listing.installed,
            marketplaces: listing.marketplaces,
          } satisfies PluginManagerOutput;
        }
        case "search": {
          if (!parsed.query) return failure("search", "search needs a query.");
          const results = await port.search({ workingDirectory, query: parsed.query });
          return {
            status: "success",
            action: "search",
            message: `${results.length} plugin${results.length === 1 ? "" : "s"} match "${parsed.query}".`,
            results,
          } satisfies PluginManagerOutput;
        }
        case "info": {
          if (!parsed.plugin) return failure("info", "info needs a plugin (name@marketplace).");
          const listing = await port.list({ workingDirectory });
          const installed = listing.installed.find((plugin) => plugin.id === parsed.plugin);
          const plan = await port.plan({
            workingDirectory,
            action: installed ? "enable" : "install",
            plugin: parsed.plugin,
          });
          return {
            status: "success",
            action: "info",
            message: installed
              ? `${parsed.plugin} is installed and ${installed.enabled ? "enabled" : "disabled"}.`
              : `${parsed.plugin} is not installed.`,
            plan,
          } satisfies PluginManagerOutput;
        }
        default: {
          if (!parsed.plan || parsed.plan.action !== parsed.action || parsed.plan.plugin !== parsed.plugin) {
            return failure(parsed.action, "The plugin change has no plan. Nothing was changed.");
          }
          const applied = await port.apply({ workingDirectory, plan: parsed.plan, abortSignal: context.abortSignal });
          return {
            status: applied.status,
            action: parsed.action,
            message: applied.message,
            plan: applied.plan ?? parsed.plan,
            ...(applied.diagnostics.length ? { diagnostics: applied.diagnostics } : {}),
          } satisfies PluginManagerOutput;
        }
      }
    } catch (error) {
      if (context.abortSignal.aborted) throw error;
      if (error instanceof PluginManagerError) return failure(parsed.action, error.message);
      return failure(parsed.action, error instanceof Error ? error.message : String(error));
    }
  };

  return {
    capability: "List, search and (with the user's approval each time) install, enable, disable or remove plugins",
    metadata: {
      name: PLUGIN_MANAGER_TOOL_NAME,
      description: DESCRIPTION,
      modelInstructions: [
        "Use PluginManager to see or change the user's plugins; every change is approved by the user in Orvlet.",
        "If a task would clearly benefit from an uninstalled plugin, propose it: search, explain why, then call install; the user's approval prompt is the install button.",
      ],
      readOnly: true,
      destructive: false,
      concurrentSafe: false,
      timeoutMs: PLUGIN_MANAGER_TIMEOUT_MS,
      maxOutputBytes: PLUGIN_MANAGER_MODEL_BYTES,
      sideEffectScope: "none",
      riskLevel: "low",
      needsApproval: false,
    },
    handler,
    resolveInput,
    resolvePermissionCapability: resolvePluginManagerPermission,
    formatModelContent: formatPluginManagerModelContent,
    inputSchema: PluginManagerInputJsonSchema,
    outputSchema: PluginManagerOutputJsonSchema,
    runtimeInputSchema: PluginManagerInputSchema,
    runtimeOutputSchema: PluginManagerOutputSchema,
    permission: READ_PERMISSION,
    resultBudget: {
      maxInlineBytes: PLUGIN_MANAGER_MODEL_BYTES,
      maxModelBytes: PLUGIN_MANAGER_MODEL_BYTES,
      strategy: "truncate",
      preview: { maxBytes: PLUGIN_MANAGER_MODEL_BYTES, direction: "head" },
    },
    timeout: {
      kind: "timed",
      defaultMs: PLUGIN_MANAGER_TIMEOUT_MS,
      maxMs: PLUGIN_MANAGER_TIMEOUT_MS,
      allowCallOverride: false,
    },
    cancellation: {
      supported: true,
      cleanup: "none",
      userVisibleMessage: "PluginManager was cancelled",
    },
    trace: {
      required: true,
      propagateToAdapters: false,
      recordInput: "summary",
      recordOutput: "summary",
    },
  };
}
