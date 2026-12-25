import { useCallback, useEffect, useState } from "react";
import type { ClaudeCodeMcpServerInfo } from "@orvlet/shared";
import { Switch } from "@/components/ui/switch.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { logger } from "@/logger.js";
import { SettingsResourceGroupHeader } from "@/settings/SettingsResourceGroupHeader.js";

/**
 * Settings → MCP Servers → Found in Claude Code (specs/mcp-claude-code-reuse.md). Lists the servers the
 * terminal Claude Code already has; each switch copies one into the Orvlet user MCP config (on) or
 * removes it again (off). Everything is off until the user turns it on.
 */
export function ClaudeCodeMcpSection({ onChanged }: { onChanged?: () => void }) {
  const platform = useOptionalPlatform();
  const list = platform?.listClaudeCodeMcpServers;
  const setEnabled = platform?.setClaudeCodeMcpServerEnabled;
  const [servers, setServers] = useState<ClaudeCodeMcpServerInfo[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    if (!list) return;
    try {
      setServers(await list.call(platform));
    } catch (err) {
      logger.warn("[claude-code-mcp] list failed", err instanceof Error ? err.message : String(err));
    }
  }, [list, platform]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  if (!list || !setEnabled || servers.length === 0) return null;

  const toggle = async (server: ClaudeCodeMcpServerInfo, enabled: boolean) => {
    setBusy(server.name);
    setError(null);
    try {
      const result = await setEnabled.call(platform, { name: server.name, enabled });
      if (!result.success) setError(result.error ?? "Could not change this server.");
      else onChanged?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
      await refresh();
    }
  };

  return (
    <section className="space-y-3" data-testid="claude-code-mcp-section">
      <SettingsResourceGroupHeader
        count={servers.length}
        title="Found in Claude Code"
        hint="Servers from your terminal Claude Code. Off until you turn one on; Orvlet copies it and never changes Claude Code's files."
      />
      {error ? <div role="alert" className="px-1 text-ui-base text-destructive" data-testid="claude-code-mcp-error">{error}</div> : null}
      <ul className="space-y-1">
        {servers.map((server) => (
          <li key={server.name} className="flex items-center justify-between gap-3 rounded-md px-1 py-1.5" data-testid={`claude-code-mcp-row-${server.name}`}>
            <div className="min-w-0">
              <div className="truncate text-ui-base font-medium text-foreground">{server.name}</div>
              <div className="truncate text-ui-base text-foreground-subtle">{server.transport}{server.summary ? ` · ${server.summary}` : ""}</div>
            </div>
            <Switch
              checked={server.enabled}
              disabled={busy !== null}
              aria-label={`Use ${server.name} from Claude Code`}
              data-testid={`claude-code-mcp-switch-${server.name}`}
              onCheckedChange={(next) => void toggle(server, next)}
            />
          </li>
        ))}
      </ul>
    </section>
  );
}
