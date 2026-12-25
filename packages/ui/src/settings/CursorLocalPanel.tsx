/**
 * Cursor local runtime Settings card (row 3109; specs/cursor-local-agent-row3109.md).
 * - Optional write-only Cursor API key stored in Orvlet's OS-backed credential store.
 * - Sign out forgets Orvlet's stored key without modifying Cursor's own auth store or task history.
 * - Explicit, read-only inspection of Cursor's on-disk MCP server and plugin configurations
 *   (`~/.cursor/mcp.json`, workspace `.cursor/mcp.json`, plugins) with secret values withheld.
 */
import { useState } from "react";
import type { CursorDiskConfigSummary } from "@orvlet/shared/cursor-local";
import type { ExternalAgentListItem } from "@orvlet/shared/external-agents";
import { Badge } from "@/components/ui/badge.js";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";

export function CursorLocalPanel({
  agent,
  workspacePath,
  busy,
  onSaveApiKey,
  onClearApiKey,
  onInspectConfig,
}: {
  agent: ExternalAgentListItem;
  workspacePath?: string | null;
  busy: boolean;
  onSaveApiKey: (apiKey: string) => Promise<void>;
  onClearApiKey: () => Promise<void>;
  onInspectConfig: (workspacePath?: string) => Promise<CursorDiskConfigSummary>;
}) {
  const [apiKey, setApiKey] = useState("");
  const [working, setWorking] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);
  const [configSummary, setConfigSummary] = useState<CursorDiskConfigSummary | null>(null);
  const [configError, setConfigError] = useState<string | null>(null);

  const hasStoredApiKey = agent.cursorAuth?.hasStoredApiKey === true;
  const disabled = busy || working;

  const saveApiKey = async () => {
    const trimmed = apiKey.trim();
    if (!trimmed) return;
    setAuthError(null);
    setWorking(true);
    try {
      await onSaveApiKey(trimmed);
      setApiKey("");
    } catch (error) {
      setAuthError(error instanceof Error ? error.message : String(error));
    } finally {
      setWorking(false);
    }
  };

  const clearApiKey = async () => {
    setAuthError(null);
    setWorking(true);
    try {
      await onClearApiKey();
      setApiKey("");
    } catch (error) {
      setAuthError(error instanceof Error ? error.message : String(error));
    } finally {
      setWorking(false);
    }
  };

  const inspectConfig = async () => {
    setConfigError(null);
    setWorking(true);
    try {
      const summary = await onInspectConfig(workspacePath?.trim() || undefined);
      setConfigSummary(summary);
    } catch (error) {
      setConfigError(error instanceof Error ? error.message : String(error));
    } finally {
      setWorking(false);
    }
  };

  return (
    <div className="mt-2 space-y-3 rounded-md border border-border p-3" data-testid="settings-cursor-local">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-ui-sm font-medium text-foreground">Cursor local runtime</span>
        <Badge variant={hasStoredApiKey ? "secondary" : "outline"} data-testid="settings-cursor-auth-badge">
          {hasStoredApiKey ? "API key saved" : "Using Cursor sign-in"}
        </Badge>
      </div>

      <p className="text-ui-xs text-foreground-subtle">
        Uses your own Cursor CLI sign-in by default, or an optional Cursor API key kept in Orvlet&apos;s
        OS-backed credential store and passed only to the Cursor local runtime subprocess.
      </p>

      <div className="space-y-1.5">
        <label className="block text-ui-sm text-foreground-subtle" htmlFor={`cursor-api-key-${agent.id}`}>
          Cursor API key (optional)
        </label>
        <div className="flex flex-wrap items-center gap-2">
          <Input
            id={`cursor-api-key-${agent.id}`}
            type="password"
            value={apiKey}
            disabled={disabled}
            placeholder={hasStoredApiKey ? "Saved in credential store (enter to replace)" : "Enter Cursor API key"}
            autoComplete="new-password"
            spellCheck={false}
            data-testid="settings-cursor-api-key-input"
            className="min-w-48 flex-1"
            onChange={(event) => setApiKey(event.target.value)}
          />
          <Button
            type="button"
            size="sm"
            disabled={disabled || !apiKey.trim()}
            onClick={() => void saveApiKey()}
            data-testid="settings-cursor-api-key-save"
          >
            Save API key
          </Button>
          {hasStoredApiKey ? (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={disabled}
              onClick={() => void clearApiKey()}
              data-testid="settings-cursor-api-key-clear"
            >
              Sign out (forget API key)
            </Button>
          ) : null}
        </div>
        <p className="text-ui-xs text-foreground-subtle">
          Forgetting this key clears only Orvlet&apos;s credential store; Cursor&apos;s own sign-in and your task history stay untouched.
        </p>
        {authError ? (
          <p role="alert" className="text-ui-xs text-destructive" data-testid="settings-cursor-auth-error">
            {authError}
          </p>
        ) : null}
      </div>

      <div className="space-y-2 border-t border-border pt-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-ui-sm font-medium text-foreground">Cursor MCP &amp; plugins on disk</span>
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={disabled}
            onClick={() => void inspectConfig()}
            data-testid="settings-cursor-inspect-config"
          >
            {configSummary ? "Refresh config" : "Inspect Cursor config"}
          </Button>
        </div>
        <p className="text-ui-xs text-foreground-subtle">
          Read-only summary of ~/.cursor/mcp.json, project .cursor/mcp.json, and Cursor plugins. Secret values are withheld.
        </p>
        {configError ? (
          <p role="alert" className="text-ui-xs text-destructive" data-testid="settings-cursor-config-error">
            {configError}
          </p>
        ) : null}
        {configSummary ? (
          <div className="space-y-2" data-testid="settings-cursor-config-summary">
            <p className="text-ui-xs text-foreground-subtle">
              {configSummary.mcpServers.length} MCP server{configSummary.mcpServers.length === 1 ? "" : "s"},{" "}
              {configSummary.plugins.length} plugin{configSummary.plugins.length === 1 ? "" : "s"}
            </p>
            {configSummary.mcpServers.length > 0 ? (
              <ul className="space-y-1.5" data-testid="settings-cursor-mcp-list">
                {configSummary.mcpServers.map((server) => (
                  <li
                    key={`${server.scope}:${server.sourcePath}:${server.name}`}
                    className="rounded border border-border px-2.5 py-1.5 text-ui-xs"
                  >
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="font-medium text-foreground">{server.name}</span>
                      <Badge variant="outline">{server.scope}</Badge>
                      <Badge variant="outline">{server.transport}</Badge>
                      <Badge variant={server.status === "invalid" ? "destructive" : "secondary"}>
                        {server.status}
                      </Badge>
                    </div>
                    {server.command || server.url ? (
                      <p className="mt-0.5 break-all font-mono text-ui-xs text-foreground-subtle">
                        {server.command ?? server.url}
                      </p>
                    ) : null}
                    {server.envKeys.length > 0 ? (
                      <p className="mt-0.5 text-ui-xs text-foreground-subtle">
                        Env keys: {server.envKeys.join(", ")}
                      </p>
                    ) : null}
                    {server.headerKeys.length > 0 ? (
                      <p className="mt-0.5 text-ui-xs text-foreground-subtle">
                        Headers: {server.headerKeys.join(", ")}
                      </p>
                    ) : null}
                    {server.hasRedactedSecrets ? (
                      <p className="mt-0.5 text-ui-xs text-foreground-subtle">
                        Secrets withheld from display and logs.
                      </p>
                    ) : null}
                    {server.note ? (
                      <p className="mt-0.5 text-ui-xs text-foreground-subtle">{server.note}</p>
                    ) : null}
                  </li>
                ))}
              </ul>
            ) : null}
            {configSummary.plugins.length > 0 ? (
              <ul className="space-y-1.5" data-testid="settings-cursor-plugin-list">
                {configSummary.plugins.map((plugin) => (
                  <li
                    key={`${plugin.scope}:${plugin.sourcePath}:${plugin.id}`}
                    className="rounded border border-border px-2.5 py-1.5 text-ui-xs"
                  >
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="font-medium text-foreground">{plugin.name}</span>
                      {plugin.version ? <span className="text-foreground-subtle">v{plugin.version}</span> : null}
                      <Badge variant="outline">{plugin.scope}</Badge>
                      <Badge variant={plugin.status === "invalid" ? "destructive" : "secondary"}>
                        {plugin.status}
                      </Badge>
                    </div>
                    {plugin.description ? (
                      <p className="mt-0.5 text-ui-xs text-foreground-subtle">{plugin.description}</p>
                    ) : null}
                    {plugin.mcpServerNames.length > 0 ? (
                      <p className="mt-0.5 text-ui-xs text-foreground-subtle">
                        Plugin MCP servers: {plugin.mcpServerNames.join(", ")}
                      </p>
                    ) : null}
                    {plugin.note ? (
                      <p className="mt-0.5 text-ui-xs text-foreground-subtle">{plugin.note}</p>
                    ) : null}
                  </li>
                ))}
              </ul>
            ) : null}
            {configSummary.mcpServers.length === 0 && configSummary.plugins.length === 0 ? (
              <p className="text-ui-xs text-foreground-subtle">
                No MCP servers or plugins found in Cursor config on disk.
              </p>
            ) : null}
            {configSummary.diagnostics.length > 0 ? (
              <ul className="space-y-0.5 text-ui-xs text-destructive" data-testid="settings-cursor-config-diagnostics">
                {configSummary.diagnostics.map((item, idx) => (
                  <li key={idx}>{item}</li>
                ))}
              </ul>
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  );
}
