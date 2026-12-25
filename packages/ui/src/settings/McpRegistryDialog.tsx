import { useRef, useState } from "react";
import { ExternalLink, Loader2, Search } from "lucide-react";
import {
  mapMcpRegistryServer,
  MCP_REGISTRY_BASE_URL,
  type McpPresetServerDraft,
  type McpRegistryServer,
} from "@orvlet/shared";
import type { IMcpSyncService } from "@orvlet/services";
import { Button } from "@/components/ui/button.js";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog.js";
import { Input } from "@/components/ui/input.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { isImeComposingKeyEvent } from "@/lib/imeComposition.js";

export interface McpRegistryPick {
  serverName: string;
  /** A registry or Bonjour draft, or a preset draft that may also carry OAuth settings. */
  draft: McpPresetServerDraft;
  /**
   * Where the draft came from: the MCP Registry (default), a Bonjour browse
   * (specs/bonjour-mcp-discovery.md) or a saved preset (specs/mcp-presets.md).
   */
  origin?: "registry" | "bonjour" | "preset" | "bundled";
  /** For a preset: its origin line, shown above the form. For a bundled server: what it does. */
  provenance?: string;
  /** For a bundled server: programs it needs on this Mac and does not ship. */
  requires?: string[];
}

/**
 * Explicit MCP Registry search (specs/plugin-sources.md). Opening the dialog makes no request; each
 * search is one user action. Picking an option only opens a prefilled MCP server form; nothing is
 * saved or started until the user presses Save there.
 */
export function McpRegistryDialog({
  open,
  onOpenChange,
  registryService,
  onPick,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  registryService: Pick<IMcpSyncService, "searchMcpRegistry"> | undefined;
  onPick: (pick: McpRegistryPick) => void;
}) {
  const { intl } = useOrvletIntl();
  const platform = useOptionalPlatform();
  const [query, setQuery] = useState("");
  const [servers, setServers] = useState<McpRegistryServer[] | null>(null);
  const [nextCursor, setNextCursor] = useState<string | undefined>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const compositionActiveRef = useRef(false);
  const requestIdRef = useRef(0);

  const runSearch = async (cursor?: string) => {
    if (!registryService || loading) return;
    const requestId = ++requestIdRef.current;
    setLoading(true);
    setError(null);
    try {
      const result = await registryService.searchMcpRegistry({
        query,
        ...(cursor ? { cursor } : {}),
      });
      if (requestId !== requestIdRef.current) return;
      setServers((previous) =>
        cursor && previous ? [...previous, ...result.servers] : result.servers,
      );
      setNextCursor(result.nextCursor);
    } catch (searchError) {
      if (requestId !== requestIdRef.current) return;
      setError(searchError instanceof Error ? searchError.message : String(searchError));
    } finally {
      if (requestId === requestIdRef.current) setLoading(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="w-[min(640px,calc(100vw-2rem))] max-w-none"
        data-testid="mcp-registry-dialog"
      >
        <DialogTitle className="text-ui-lg font-medium text-foreground">
          {intl.formatMessage({ id: "settings.mcp.registry.title" })}
        </DialogTitle>
        <p className="text-ui-sm text-foreground-subtle">
          {intl.formatMessage({ id: "settings.mcp.registry.trustNote" })}{" "}
          {platform ? (
            <button
              type="button"
              className="inline-flex items-center gap-1 text-foreground underline-offset-2 hover:underline"
              onClick={() => platform.openExternal(MCP_REGISTRY_BASE_URL)}
            >
              registry.modelcontextprotocol.io
              <ExternalLink className="size-3" aria-hidden="true" />
            </button>
          ) : null}
        </p>
        <div className="flex gap-2">
          <Input
            type="text"
            size="lg"
            autoFocus
            data-testid="mcp-registry-search-input"
            aria-label={intl.formatMessage({ id: "settings.mcp.registry.searchLabel" })}
            placeholder={intl.formatMessage({ id: "settings.mcp.registry.searchLabel" })}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onCompositionStart={() => {
              compositionActiveRef.current = true;
            }}
            onCompositionEnd={() => {
              compositionActiveRef.current = false;
            }}
            onKeyDown={(event) => {
              if (event.key !== "Enter") return;
              if (
                isImeComposingKeyEvent({
                  compositionActive: compositionActiveRef.current,
                  nativeEvent: event.nativeEvent,
                })
              ) {
                return;
              }
              event.preventDefault();
              void runSearch();
            }}
          />
          <Button
            type="button"
            variant="default"
            size="lg"
            data-testid="mcp-registry-search-submit"
            disabled={!registryService || loading}
            onClick={() => void runSearch()}
          >
            {loading ? (
              <Loader2 data-icon="inline-start" className="animate-spin" aria-hidden="true" />
            ) : (
              <Search data-icon="inline-start" aria-hidden="true" />
            )}
            {intl.formatMessage({ id: "settings.mcp.registry.search" })}
          </Button>
        </div>
        {!registryService ? (
          <p className="text-ui-sm text-foreground-subtle">
            {intl.formatMessage({ id: "settings.mcp.registry.unavailable" })}
          </p>
        ) : null}
        {error ? (
          <div
            role="alert"
            data-testid="mcp-registry-error"
            className="rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-ui-sm break-words text-destructive"
          >
            {error}
          </div>
        ) : null}
        <div className="max-h-[min(480px,55vh)] space-y-1 overflow-y-auto">
          {servers && servers.length === 0 ? (
            <p className="px-1 py-2 text-ui-base text-foreground-subtle">
              {intl.formatMessage({ id: "settings.mcp.registry.empty" })}
            </p>
          ) : null}
          {(servers ?? []).map((server, index) => (
            <McpRegistryServerRow
              key={`${server.name}:${server.version ?? ""}:${index}`}
              server={server}
              onPick={onPick}
            />
          ))}
          {nextCursor ? (
            <div className="flex justify-center py-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={loading}
                onClick={() => void runSearch(nextCursor)}
              >
                {intl.formatMessage({ id: "settings.mcp.registry.more" })}
              </Button>
            </div>
          ) : null}
        </div>
      </DialogContent>
    </Dialog>
  );
}

function McpRegistryServerRow({
  server,
  onPick,
}: {
  server: McpRegistryServer;
  onPick: (pick: McpRegistryPick) => void;
}) {
  const { intl } = useOrvletIntl();
  const platform = useOptionalPlatform();
  const options = mapMcpRegistryServer(server);
  const repositoryUrl = server.repository?.url?.startsWith("https://")
    ? server.repository.url
    : undefined;
  return (
    <div
      className="rounded-lg px-2 py-2 transition-colors hover:bg-hover"
      data-testid="mcp-registry-server-row"
      data-registry-server-name={server.name}
    >
      <div className="flex min-w-0 items-center gap-1.5">
        <span className="truncate text-ui-base font-medium text-foreground">
          {server.title ?? server.name}
        </span>
        {server.version ? (
          <span className="shrink-0 text-ui-sm text-foreground-subtle">{server.version}</span>
        ) : null}
        {repositoryUrl && platform ? (
          <button
            type="button"
            className="shrink-0 text-foreground-subtle hover:text-foreground"
            title={repositoryUrl}
            aria-label={intl.formatMessage(
              { id: "settings.mcp.registry.openRepository" },
              { name: server.name },
            )}
            onClick={() => platform.openExternal(repositoryUrl)}
          >
            <ExternalLink className="size-3.5" aria-hidden="true" />
          </button>
        ) : null}
      </div>
      <div className="truncate text-ui-sm text-foreground-subtle">{server.name}</div>
      {server.description ? (
        <div className="mt-0.5 text-ui-sm text-foreground-subtle">{server.description}</div>
      ) : null}
      <div className="mt-1.5 flex flex-wrap gap-1.5">
        {options.drafts.map((draft) => (
          <Button
            key={draft.key}
            type="button"
            variant="outline"
            size="sm"
            data-testid="mcp-registry-use-option"
            data-registry-option={draft.key}
            onClick={() => onPick({ serverName: server.name, draft })}
          >
            {intl.formatMessage({ id: "settings.mcp.registry.use" }, { option: draft.label })}
          </Button>
        ))}
        {options.unsupported.map((option) => (
          <span
            key={option.key}
            className="text-ui-sm text-foreground-subtle"
            title={option.reason}
          >
            {intl.formatMessage(
              { id: "settings.mcp.registry.unsupported" },
              { option: option.label, reason: option.reason },
            )}
          </span>
        ))}
      </div>
    </div>
  );
}
