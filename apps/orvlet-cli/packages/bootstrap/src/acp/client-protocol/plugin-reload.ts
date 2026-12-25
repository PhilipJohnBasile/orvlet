// Reload or add plugins in a running session (specs/client-protocol-extensions.md, row 1939).
// The session's plugin-derived resources (commands, agents, skills, hooks, MCP servers) are built when
// its app is created, so a reload reopens the app on the same stored session between prompts and
// reports what the fresh discovery found. A reload changes the system prompt and tool list, which
// invalidates the provider's prompt cache; the caller can hold such a reload until the user agrees.
import { randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { z } from "zod";
import type { McpServerStatus, PluginLoadOutcome } from "@orvlet/contracts";
import { AcpError, AcpErrorCode, parseParams } from "../protocol.js";

const sessionId = z.string().min(1).max(512);

export const pluginParamsSchemas = {
  reload: z
    .object({
      sessionId,
      extraPluginDirs: z
        .array(z.string().min(1).max(4096).refine((value) => isAbsolute(value), { message: "must be an absolute path" }))
        .max(16)
        .optional(),
      holdIfCacheWarm: z.boolean().default(false),
    })
    .strict(),
  confirm: z.object({ sessionId, reloadId: z.string().min(1).max(128), apply: z.boolean() }).strict(),
};

/** What the reloader needs from the session registry and from the app of a session. */
export interface PluginReloadHost {
  /** Throws `-32002` for an unknown session. */
  assertSession(sessionId: string): void;
  isPrompting(sessionId: string): boolean;
  /** True when the session already ran a turn, so its prompt cache may be warm. */
  cacheWarm(sessionId: string): Promise<boolean>;
  /** Reopens the session's app with these extra plugin folders; resolves with the new app's view. */
  reopen(sessionId: string, extraPluginDirs: readonly string[]): Promise<PluginAppView>;
}

export interface PluginAppView {
  listPlugins?: () => Promise<PluginLoadOutcome>;
  listMcpServers?: () => Promise<Record<string, McpServerStatus>>;
}

export async function describePluginState(app: PluginAppView, extraPluginDirs: readonly string[]) {
  const outcome = (await app.listPlugins?.()) ?? { plugins: [], diagnostics: [] as PluginLoadOutcome["diagnostics"] };
  const components = (kind: "command" | "agent" | "skill") =>
    outcome.plugins
      .filter((plugin) => plugin.enabled)
      .flatMap((plugin) =>
        plugin.components
          .filter((group) => group.kind === kind)
          .flatMap((group) => group.items.map((item) => ({ plugin: plugin.id, name: item.name, ...(item.description ? { description: item.description } : {}) }))),
      );
  const mcp: Record<string, McpServerStatus> = (await app.listMcpServers?.().catch(() => ({}))) ?? {};
  return {
    plugins: outcome.plugins.map((plugin) => ({
      id: plugin.id,
      name: plugin.name,
      enabled: plugin.enabled,
      ...(plugin.version ? { version: plugin.version } : {}),
      rootPath: plugin.rootPath,
      source: plugin.source,
    })),
    extraPluginDirs: extraPluginDirs.map((dir) => ({
      path: dir,
      loaded: outcome.plugins.some((plugin) => resolve(plugin.rootPath) === resolve(dir)),
    })),
    commands: components("command"),
    agents: components("agent"),
    skills: components("skill"),
    mcpServers: Object.entries(mcp).map(([name, status]) => ({
      name,
      status: status.status,
      transport: status.transport,
      toolCount: status.toolCount,
      ...(status.error ? { error: status.error } : {}),
    })),
    diagnostics: outcome.diagnostics.map((diagnostic) => ({
      code: diagnostic.code,
      severity: diagnostic.severity,
      message: diagnostic.message,
      ...(diagnostic.path ? { path: diagnostic.path } : {}),
    })),
  };
}

interface HeldReload {
  reloadId: string;
  extraPluginDirs: string[];
}

export class PluginReloader {
  private readonly held = new Map<string, HeldReload>();
  /** Folders added to a session so far; a later reload keeps them. */
  private readonly extras = new Map<string, string[]>();

  constructor(private readonly host: PluginReloadHost) {}

  async reload(rawParams: unknown) {
    const params = parseParams(pluginParamsSchemas.reload, rawParams);
    this.host.assertSession(params.sessionId);
    if (this.host.isPrompting(params.sessionId))
      throw new AcpError(AcpErrorCode.InvalidRequest, "A prompt is running in this session; reload plugins between prompts.");
    const added = await this.validateFolders(params.extraPluginDirs ?? []);
    const combined = [...new Set([...(this.extras.get(params.sessionId) ?? []), ...added])];
    if (params.holdIfCacheWarm && (await this.host.cacheWarm(params.sessionId))) {
      const reloadId = randomUUID();
      this.held.set(params.sessionId, { reloadId, extraPluginDirs: combined });
      return {
        status: "held" as const,
        reloadId,
        reason: "prompt_cache" as const,
        message:
          "Reloading plugins changes the system prompt and tool list, so the model's prompt cache for this session would be invalidated. Nothing changed; confirm with _orvlet/plugins/reload_confirm to apply it.",
      };
    }
    return await this.apply(params.sessionId, combined);
  }

  async confirm(rawParams: unknown) {
    const params = parseParams(pluginParamsSchemas.confirm, rawParams);
    this.host.assertSession(params.sessionId);
    const held = this.held.get(params.sessionId);
    if (!held || held.reloadId !== params.reloadId)
      throw new AcpError(AcpErrorCode.InvalidParams, "No such held reload (it may have been applied or discarded already).", { reason: "unknown_reload" });
    this.held.delete(params.sessionId);
    if (!params.apply) return { status: "discarded" as const };
    if (this.host.isPrompting(params.sessionId))
      throw new AcpError(AcpErrorCode.InvalidRequest, "A prompt is running in this session; reload plugins between prompts.");
    return await this.apply(params.sessionId, held.extraPluginDirs);
  }

  closeSession(sessionId: string): void {
    this.held.delete(sessionId);
    this.extras.delete(sessionId);
  }

  private async apply(sessionId: string, extraPluginDirs: string[]) {
    const view = await this.host.reopen(sessionId, extraPluginDirs);
    this.extras.set(sessionId, extraPluginDirs);
    return { status: "reloaded" as const, ...(await describePluginState(view, extraPluginDirs)) };
  }

  private async validateFolders(folders: readonly string[]): Promise<string[]> {
    const valid: string[] = [];
    for (const folder of folders) {
      const info = await stat(folder).catch(() => undefined);
      if (!info?.isDirectory())
        throw new AcpError(AcpErrorCode.InvalidParams, `Not a folder: ${folder}`, { reason: "bad_plugin_folder", path: folder });
      valid.push(resolve(folder));
    }
    return valid;
  }
}
