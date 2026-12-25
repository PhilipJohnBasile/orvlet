import { useEffect, useState } from "react";
import type { McpBridgeState } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { toast } from "@/components/ui/toast.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { logger } from "@/logger.js";
import { SettingsSubsection, SwitchRow } from "@/settings/SettingsFormRows.js";

/**
 * Settings → MCP → Use Orvlet from other apps (specs/mcp-server-mode.md, "The switch"): off by
 * default; when on, the status and the exact configuration snippet to copy. Orvlet never writes
 * other apps' configuration files. Desktop only; renders nothing elsewhere.
 */
export function McpBridgeSettings() {
  const platform = useOptionalPlatform();
  const [state, setState] = useState<McpBridgeState | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!platform?.getMcpBridgeState) return;
    let disposed = false;
    void platform
      .getMcpBridgeState()
      .then((next) => {
        if (!disposed) setState(next);
      })
      .catch((error: unknown) => logger.warn("[mcp-bridge] state read failed", error));
    const dispose = platform.onMcpBridgeStateChanged?.((next) => setState(next));
    return () => {
      disposed = true;
      dispose?.();
    };
  }, [platform]);

  if (!platform?.getMcpBridgeState || !platform.configureMcpBridge || !state) return null;
  const configure = platform.configureMcpBridge;

  const setEnabled = async (enabled: boolean) => {
    setBusy(true);
    try {
      setState(await configure({ enabled }));
    } catch (error) {
      logger.warn("[mcp-bridge] configure failed", error);
      toast("Orvlet could not change this setting.", { variant: "warning" });
    } finally {
      setBusy(false);
    }
  };

  const copySnippet = async () => {
    if (!state.snippet) return;
    try {
      await navigator.clipboard.writeText(state.snippet);
      toast("Copied the configuration.");
    } catch (error) {
      logger.warn("[mcp-bridge] copy failed", error);
      toast("Could not copy. Select the text and copy it instead.", { variant: "warning" });
    }
  };

  const statusText =
    state.status === "listening"
      ? "On. Apps set up with the snippet below can reach Orvlet while it runs."
      : state.status === "starting"
        ? "Starting…"
        : state.status === "error"
          ? `Could not start: ${state.error ?? "unknown error"}`
          : "Off. Nothing listens for other apps.";

  return (
    <div data-testid="settings-mcp-bridge">
      <SettingsSubsection
        title="Use Orvlet from other apps"
        description="Let MCP clients on this Mac, such as Claude Desktop or Cursor, start tasks in your open projects, follow them, read their transcripts and list your models. Orvlet asks you before each new task starts, the task runs in Ask before changes, and you approve every change here. Other apps can never answer approvals or use Full access."
      >
        <SwitchRow
          label="Use Orvlet from other apps"
          description={statusText}
          checked={state.enabled}
          disabled={busy}
          testId="settings-mcp-bridge-enabled"
          onChange={(checked) => setEnabled(checked)}
        />
        {state.enabled && state.status === "error" ? (
          <p className="px-4 py-3 text-ui-base text-foreground-subtle" role="status">
            <Button variant="link" className="h-auto p-0" disabled={busy} onClick={() => void setEnabled(true)}>
              Try again
            </Button>
          </p>
        ) : null}
        {state.enabled && state.snippet ? (
          <div className="space-y-3 px-4 py-3">
            <p className="text-ui-base text-foreground-subtle">
              Add this to the other app's MCP configuration yourself (for example Claude Desktop's
              claude_desktop_config.json or Cursor's mcp.json). Orvlet does not edit other apps'
              files. The snippet contains no password or token.
            </p>
            <pre
              className="max-h-72 overflow-auto rounded-lg border border-border bg-background p-3 font-mono text-ui-sm text-foreground select-text focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-input-border-focused"
              data-testid="settings-mcp-bridge-snippet"
              tabIndex={0}
              role="region"
              aria-label="MCP configuration snippet"
            >
              {state.snippet}
            </pre>
            <Button
              variant="outline"
              size="sm"
              aria-label="Copy the configuration snippet"
              onClick={() => void copySnippet()}
              data-testid="settings-mcp-bridge-copy"
            >
              Copy
            </Button>
          </div>
        ) : null}
        {state.enabled && state.snippetError ? (
          <p className="px-4 py-3 text-ui-base text-foreground-subtle" role="status">
            {state.snippetError}
          </p>
        ) : null}
      </SettingsSubsection>
    </div>
  );
}
