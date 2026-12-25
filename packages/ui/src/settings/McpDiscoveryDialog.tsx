import { useRef, useState } from "react";
import { Loader2, Radar } from "lucide-react";
import { mcpBonjourServerDraft, type McpBonjourBrowseResult, type McpBonjourServer } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { logger } from "@/logger.js";
import type { McpRegistryPick } from "@/settings/McpRegistryDialog.js";

/** What **Set up…** hands to the new-server form: name, transport and URL only. */
export function mcpDiscoveryPick(server: McpBonjourServer): McpRegistryPick {
  return { serverName: server.displayName, draft: mcpBonjourServerDraft(server), origin: "bonjour" };
}

/**
 * Settings → MCP → Find on this network (specs/bonjour-mcp-discovery.md). Opening the dialog does
 * nothing; each Search is one bounded Bonjour browse in Main. A listed server is never connected,
 * trusted or saved here: Set up… opens the prefilled new-server form, and only its Save writes.
 */
export function McpDiscoveryDialog({
  open,
  onOpenChange,
  onPick,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onPick: (pick: McpRegistryPick) => void;
}) {
  const platform = useOptionalPlatform();
  const [result, setResult] = useState<McpBonjourBrowseResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const requestIdRef = useRef(0);
  const browse = platform?.browseLocalMcpServers;

  const runSearch = async () => {
    if (!browse || loading) return;
    const requestId = ++requestIdRef.current;
    setLoading(true);
    setError(null);
    try {
      const next = await browse();
      if (requestId !== requestIdRef.current) return;
      setResult(next);
      setError(next.error ?? null);
    } catch (browseError) {
      if (requestId !== requestIdRef.current) return;
      logger.warn("[mcp-discovery] browse failed", browseError);
      setError("Orvlet could not search this network.");
    } finally {
      if (requestId === requestIdRef.current) setLoading(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="w-[min(640px,calc(100vw-2rem))] max-w-none" data-testid="mcp-discovery-dialog">
        <DialogTitle className="text-ui-lg font-medium text-foreground">Find MCP servers on this network</DialogTitle>
        <p className="text-ui-sm text-foreground-subtle">
          Lists MCP servers on this Mac or your local network that announce themselves with Bonjour. Orvlet
          does not connect to a server it finds. Set up… opens a new server form for you to check and save.
        </p>
        <div className="flex">
          <Button
            type="button"
            variant="default"
            size="lg"
            data-testid="mcp-discovery-search"
            disabled={!browse || loading}
            onClick={() => void runSearch()}
          >
            {loading ? (
              <Loader2 data-icon="inline-start" className="animate-spin" aria-hidden="true" />
            ) : (
              <Radar data-icon="inline-start" aria-hidden="true" />
            )}
            {loading ? "Searching…" : "Search"}
          </Button>
        </div>
        {!browse ? (
          <p className="text-ui-sm text-foreground-subtle">Network discovery is available in the desktop app.</p>
        ) : null}
        {error ? (
          <div
            role="alert"
            data-testid="mcp-discovery-error"
            className="rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-ui-sm break-words text-destructive"
          >
            {error}
          </div>
        ) : null}
        <div className="max-h-[min(480px,55vh)] space-y-1 overflow-y-auto" data-testid="mcp-discovery-results">
          {result && !result.error && result.servers.length === 0 ? (
            <p className="px-1 py-2 text-ui-base text-foreground-subtle" data-testid="mcp-discovery-empty">
              No MCP servers announce themselves on this network.
            </p>
          ) : null}
          {(result?.servers ?? []).map((server) => (
            <div
              key={server.id}
              className="flex items-start justify-between gap-3 rounded-lg px-2 py-2 transition-colors hover:bg-hover"
              data-testid="mcp-discovery-row"
              data-discovery-id={server.id}
            >
              <div className="min-w-0">
                {/* The address is what the user checks; any device can announce any name. */}
                <div className="truncate font-mono text-ui-base font-medium text-foreground" title={server.url} data-testid="mcp-discovery-url">
                  {server.url}
                </div>
                <div className="truncate text-ui-sm text-foreground-subtle" data-testid="mcp-discovery-host">
                  {server.host}:{server.port} · {server.transport === "sse" ? "SSE" : "HTTP"}
                  {server.local ? " · this Mac" : ""}
                </div>
                <div className="truncate text-ui-sm text-foreground-subtle" data-testid="mcp-discovery-name">
                  “{server.displayName}” (name from the announcement, not verified)
                </div>
              </div>
              <Button
                type="button"
                variant="outline"
                size="sm"
                data-testid="mcp-discovery-set-up"
                onClick={() => onPick(mcpDiscoveryPick(server))}
              >
                Set up…
              </Button>
            </div>
          ))}
          {result && (result.truncated || result.unresolved > 0) ? (
            <p className="px-1 py-2 text-ui-sm text-foreground-subtle" data-testid="mcp-discovery-note">
              {result.truncated ? "More servers were found than are shown. " : ""}
              {result.unresolved > 0
                ? `${result.unresolved} announced ${result.unresolved === 1 ? "server" : "servers"} did not answer in time.`
                : ""}
            </p>
          ) : null}
        </div>
      </DialogContent>
    </Dialog>
  );
}
